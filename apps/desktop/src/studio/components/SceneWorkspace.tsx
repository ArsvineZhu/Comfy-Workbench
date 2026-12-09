import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Plus, Redo2, Share2, Undo2 } from "lucide-react";
import type { StoredCollection } from "@comfy-workbench/protocol";
import { ShareWithAgentDialog } from "@/components/ShareWithAgentDialog";
import { Button } from "@/components/ui/button";
import { ExpandableField } from "@/components/ui/expandable-field";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";
import type {
  PromptCollection,
  PromptScene,
  TagSection,
} from "@/studio/contracts/document";
import type { LintRulesDocument } from "@/studio/contracts/intelligence";
import type { CompiledSceneOutput } from "@/studio/document/compile";
import type { PromptDiagnosticItem } from "@/studio/document/conflicts";
import type { ResolvedTokenEntry } from "@/studio/document/inheritance";
import { createSection, createToken, moveSceneToken, tokensFromRaw } from "@/studio/document/model";
import { stripWeightFromRaw } from "@/studio/document/raw";
import type { TagCandidate } from "@/studio/integrations/keyword/keywordTypes";
import { CompiledPreviewDrawer } from "./CompiledPreviewDrawer";
import { DiagnosticsPopoverButton } from "./DiagnosticsDrawer";
import { InheritedContextStrip } from "./InheritedContextStrip";
import { LintRulesModal } from "./LintRulesModal";
import { ProposalDiffBanner } from "./ProposalDiffBanner";
import { QuickAddInput } from "./QuickAddInput";
import { SceneTokenDrag, SceneTokenDropZone, type MoveSceneToken, type SceneTokenDestination } from "./SceneTokenDrag";
import { TagSectionCard } from "./TagSectionCard";
import { TokenPopover } from "./TokenPopover";
import { WardrobeOverrideBar } from "./WardrobeOverrideBar";
import "./SceneWorkspace.css";

interface SceneWorkspaceProps {
  collection: PromptCollection;
  scene: PromptScene;
  compiled: CompiledSceneOutput;
  translations: ReadonlyMap<string, string | null>;
  diagnostics: PromptDiagnosticItem[];
  lintRules: LintRulesDocument | null;
  canUndo: boolean;
  canRedo: boolean;
  revisionConflict?: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onReloadFromServer?: () => void;
  onForceSaveOverwrite?: () => void;
  onChangeCollection: (updater: (cur: PromptCollection) => PromptCollection) => void;
  onApplyServerCollection?: (stored: StoredCollection) => void;
  onUpdateScene: (updater: (scene: PromptScene) => PromptScene) => void;
  onWhitelistTag: (tag: string) => Promise<void>;
  onSaveLintRules: (doc: LintRulesDocument) => Promise<LintRulesDocument>;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function SceneWorkspace({
  collection,
  scene,
  compiled,
  translations,
  diagnostics,
  lintRules,
  canUndo,
  canRedo,
  revisionConflict = false,
  onUndo,
  onRedo,
  onReloadFromServer,
  onForceSaveOverwrite,
  onChangeCollection,
  onApplyServerCollection,
  onUpdateScene,
  onWhitelistTag,
  onSaveLintRules,
  onNotify,
}: SceneWorkspaceProps) {
  const { t } = useI18n();
  const [rulesOpen, setRulesOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [inheritedOpen, setInheritedOpen] = useState(false);
  const [highlightedTokenId, setHighlightedTokenId] = useState<string | null>(null);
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
        tokens: sec.tokens.map((tok) => (tok.id === tokenId ? { ...tok, raw: nextRaw } : tok)),
      })),
      override: {
        ...cur.override,
        wardrobeTokens: cur.override.wardrobeTokens.map((tok) => (tok.id === tokenId ? { ...tok, raw: nextRaw } : tok)),
      },
      negative: cur.negative.map((tok) => (tok.id === tokenId ? { ...tok, raw: nextRaw } : tok)),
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

  const moveToken: MoveSceneToken = (tokenId, from, to, beforeTokenId) => {
    onUpdateScene((cur) => moveSceneToken(cur, tokenId, from, to, beforeTokenId));
  };
  const destinations: SceneTokenDestination[] = [
    { list: "wardrobe", label: t("studio.wardrobeLayer") },
    ...scene.sections.map((section): SceneTokenDestination => ({ list: `section:${section.id}`, label: section.title })),
    { list: "negative", label: t("studio.sceneNegative") },
  ];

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
      onNotify(t("studio.inheritMuted"));
      return;
    }
    onUpdateScene((cur) => ({
      ...cur,
      sections: cur.sections.map((sec) => ({
        ...sec,
        tokens: sec.tokens.map((tok) => (tok.id === entry.token.id ? { ...tok, enabled: false } : tok)),
      })),
      override: {
        ...cur.override,
        wardrobeTokens: cur.override.wardrobeTokens.map((tok) =>
          tok.id === entry.token.id ? { ...tok, enabled: false } : tok,
        ),
      },
      negative: cur.negative.map((tok) => (tok.id === entry.token.id ? { ...tok, enabled: false } : tok)),
    }));
    onNotify(t("studio.tagDisabled"));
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
      <div className="studio-heading-row flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-4 py-1.5 bg-[var(--bg-app)] shrink-0">
        <div className="flex flex-1 items-center gap-2 min-w-[140px]">
          <Input
            value={scene.title}
            onChange={(e) => onUpdateScene((cur) => ({ ...cur, title: e.target.value }))}
            aria-label={t("studio.sceneName")}
            className="h-7 w-full max-w-xs border-transparent bg-transparent px-1.5 text-sm font-semibold hover:border-[var(--border-hairline)] focus:border-[var(--focus-ring)] focus:bg-[var(--bg-surface)]"
          />
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <DiagnosticsPopoverButton {...diagnosticsPanelProps} />
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setShareOpen(true)}
            title={t("agent.shareButton")}
          >
            <Share2 className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">{t("agent.shareButton")}</span>
          </Button>
          <span className="mx-1 h-4 w-px bg-[var(--border-hairline)]" />
          <Button size="icon-sm" variant="ghost" disabled={!canUndo} onClick={onUndo} title={t("studio.undo")}>
            <Undo2 className="h-3.5 w-3.5" />
          </Button>
          <Button size="icon-sm" variant="ghost" disabled={!canRedo} onClick={onRedo} title={t("studio.redo")}>
            <Redo2 className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              onUpdateScene((cur) => ({
                ...cur,
                sections: [...cur.sections, createSection(t("studio.addGroupTitle", { count: cur.sections.length + 1 }))],
              }))
            }
          >
            <Plus className="h-3.5 w-3.5" />
            {t("studio.addGroup")}
          </Button>
        </div>
      </div>

      {revisionConflict ? (
        <div className="scene-conflict-banner" role="alert">
          <span className="scene-conflict-banner__msg">
            <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--geist-amber)]" />
            <span>{t("studio.conflictBanner")}</span>
          </span>
          <div className="scene-conflict-banner__actions">
            {onReloadFromServer ? (
              <Button size="sm" variant="secondary" onClick={onReloadFromServer}>
                {t("studio.conflictReload")}
              </Button>
            ) : null}
            {onForceSaveOverwrite ? (
              <Button size="sm" variant="primary" onClick={onForceSaveOverwrite}>
                {t("studio.conflictOverwrite")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <ProposalDiffBanner
        collection={collection}
        scene={scene}
        onChangeCollection={onChangeCollection}
        onApplyServerCollection={onApplyServerCollection}
        onNotify={onNotify}
      />

      <SceneTokenDrag key={scene.id} scroller={scrollContainerRef} onMoveToken={moveToken}>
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
          destinations={destinations}
          onMoveToken={moveToken}
        />

        <div className="space-y-2.5">
          {scene.sections.map((section: TagSection, idx: number) => (
            <TagSectionCard
              key={section.id}
              section={section}
              destinations={destinations}
              canMoveUp={idx > 0}
              canMoveDown={idx < scene.sections.length - 1}
              canDelete={scene.sections.length > 1}
              translations={translations}
              diagnosticsByTokenId={diagnosticsByTokenId}
              highlightedTokenId={highlightedTokenId}
              onChange={(nextSec) =>
                onUpdateScene((cur) => ({
                  ...cur,
                  sections: cur.sections.map((s) => (s.id === nextSec.id ? nextSec : s)),
                }))
              }
              onMoveSection={(dir) => moveSection(idx, dir)}
              onMoveToken={moveToken}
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

        <SceneTokenDropZone list="negative" className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)] space-y-2.5">
          <div className="flex items-center justify-between text-xs font-semibold text-[var(--fg-primary)]">
            <span>{t("studio.sceneNegative")}</span>
            <span className="text-[10px] tabular-mono text-[var(--fg-muted)]">{scene.negative.length}</span>
          </div>
          {scene.negative.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {scene.negative.map((token) => (
                <TokenPopover
                  key={token.id}
                  token={token}
                  negative
                  list="negative"
                  destinations={destinations}
                  onMoveToken={moveToken}
                  translation={translations.get(stripWeightFromRaw(token.raw))}
                  issues={diagnosticsByTokenId.get(token.id)}
                  highlighted={highlightedTokenId === token.id}
                  onUpdate={(patch) => onUpdateScene((cur) => ({
                    ...cur,
                    negative: cur.negative.map((item) => (item.id === token.id ? { ...item, ...patch } : item)),
                  }))}
                  onDelete={() => onUpdateScene((cur) => ({
                    ...cur,
                    negative: cur.negative.filter((item) => item.id !== token.id),
                  }))}
                />
              ))}
            </div>
          ) : null}
          <ExpandableField label={t("studio.addSceneNegative")}>
            <QuickAddInput placeholder={t("studio.addSceneNegativePrompt")} onAddRaw={addSceneNegative} />
          </ExpandableField>
        </SceneTokenDropZone>
      </SceneTokenDrag>

      <footer className="studio-compiled-footer shrink-0">
        <CompiledPreviewDrawer compiled={compiled} onNotify={onNotify} />
      </footer>

      <LintRulesModal
        open={rulesOpen}
        onOpenChange={setRulesOpen}
        rulesDoc={lintRules}
        onSave={onSaveLintRules}
        onNotify={onNotify}
      />

      <ShareWithAgentDialog
        open={shareOpen}
        onOpenChange={setShareOpen}
        resourceKind="collection"
        resourceId={collection.id}
        resourceLabel={collection.title}
        onNotify={onNotify}
      />
    </div>
  );
}
