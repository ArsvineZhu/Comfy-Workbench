import * as React from "react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileText, FolderPlus, History, Loader2, PanelLeft, RefreshCw, Settings, Sparkles, X } from "lucide-react";
import type { SceneTagGroups } from "@comfy-workbench/protocol";
import type { WorkspaceTab } from "../../../infra/navigation";
import { Button, SegmentedControl, TooltipProvider, cn } from "../../../ui";
import { useCollectionHierarchy, type StudioNotice } from "../hooks/useCollectionHierarchy";
import { usePreviewCompiler } from "../hooks/usePreviewCompiler";
import { useStudioGeneration } from "../hooks/useStudioGeneration";
import { appendUniqueTagTokens, applySceneTagGroupsToCollection, insertPositiveTagsIntoScene } from "../model/studioDocument";
import { formatWorkbenchErrorMessage, useStudioText } from "../model/studioText";
import {
  applyControlPatchToCollection, buildSamplingDefaultsPatch, promoteSceneControlToCollection,
  resetControlOverrideAtLayer, resolveEffectiveInputAssets,
} from "../model/workflowBindings";
import { CollectionHierarchyRail } from "./CollectionHierarchyRail";
import { LivePreviewStage } from "./LivePreviewStage";
import { ScenePromptEditor } from "./ScenePromptEditor";
import { WorkflowInspectorPanel } from "./WorkflowInspectorPanel";
import "@/styles/domains/studio.css";

const LazyCollectionSharedDrawer = lazy(() =>
  import("./CollectionSharedDrawer").then((m) => ({ default: m.CollectionSharedDrawer })),
);
const LazyTagDiscoveryView = lazy(() =>
  import("./TagDiscoveryView").then((m) => ({ default: m.TagDiscoveryView })),
);
const LazyPresetLibraryModal = lazy(() =>
  import("./StudioModals").then((m) => ({ default: m.PresetLibraryModal })),
);
const LazyBundleImportExportModal = lazy(() =>
  import("./StudioModals").then((m) => ({ default: m.BundleImportExportModal })),
);
const LazyLintRulesModal = lazy(() =>
  import("./StudioModals").then((m) => ({ default: m.LintRulesModal })),
);

type StudioSubView = "compose" | "discover";

interface StudioModalVisibilityState {
  readonly sharedDrawerOpen: boolean;
  readonly presetsOpen: boolean;
  readonly bundleOpen: boolean;
  readonly lintRulesOpen: boolean;
}

export interface StudioWorkspaceViewProps {
  onOpenSettings?: () => void;
  onNavigateTab?: (tab: WorkspaceTab) => void;
}

export function StudioWorkspaceView(props: StudioWorkspaceViewProps): React.JSX.Element {
  const { onOpenSettings, onNavigateTab } = props;
  const { locale, tr } = useStudioText();
  const [subView, setSubView] = useState<StudioSubView>("compose");
  const [layoutUi, setLayoutUi] = useState({ railOpen: true, inspectorOpen: true, redactNsfw: false });
  const [modals, setModals] = useState<StudioModalVisibilityState>({
    sharedDrawerOpen: false,
    presetsOpen: false,
    bundleOpen: false,
    lintRulesOpen: false,
  });
  const [notice, setNotice] = useState<StudioNotice | null>(null);
  const [workflowHint, setWorkflowHint] = useState("");

  const { railOpen, inspectorOpen, redactNsfw } = layoutUi;

  const noticeSeqRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notify = useCallback((message: string, tone: "default" | "error" = "default") => {
    if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    const id = ++noticeSeqRef.current;
    setNotice({ id, message, tone });
    noticeTimerRef.current = setTimeout(() => {
      setNotice((cur) => (cur?.id === id ? null : cur));
      noticeTimerRef.current = null;
    }, 4200);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const defaultSectionTitles = useMemo(
    () =>
      locale === "zh-CN"
        ? ["景别构图", "动作姿势", "角色神态", "场景与光线"]
        : ["Framing & Composition", "Action & Pose", "Expression", "Environment & Lighting"],
    [locale],
  );
  const hierarchy = useCollectionHierarchy({
    onNotify: notify,
    starterTitle: tr("studio.starterCollection", "Starter collection"),
    starterSceneTitle: tr("studio.starterScene", "Main scene"),
    defaultSectionTitles,
  });

  const targetWorkflowName = hierarchy.activeCollection?.workflowName ?? workflowHint;
  const compiler = usePreviewCompiler({
    collection: hierarchy.activeCollection,
    scene: hierarchy.activeScene,
    preset: hierarchy.activePreset,
    workflowName: targetWorkflowName,
    redactNsfw,
    onNotify: notify,
  });
  const generation = useStudioGeneration({
    collection: hierarchy.activeCollection,
    scene: hierarchy.activeScene,
    preset: hierarchy.activePreset,
    compiled: compiler.compiled,
    onNotify: notify,
  });

  if (generation.effectiveWorkflowName && generation.effectiveWorkflowName !== workflowHint) {
    setWorkflowHint(generation.effectiveWorkflowName);
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      if (event.key === "Enter" && !generation.isRunning && !generation.submitting) {
        event.preventDefault();
        void generation.submitSingleOrQuickSweep();
        return;
      }
      const target = event.target;
      const inTextInput =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable);
      if (inTextInput) return;
      if (event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) hierarchy.redo();
        else hierarchy.undo();
      } else if (event.key.toLowerCase() === "y") {
        event.preventDefault();
        hierarchy.redo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [generation, hierarchy]);

  const inputAssets = useMemo(
    () => resolveEffectiveInputAssets(hierarchy.activeCollection, hierarchy.activeScene, generation.controls),
    [generation.controls, hierarchy.activeCollection, hierarchy.activeScene],
  );
  const handlePatchControl = useCallback(
    (key: string, value: unknown) => {
      const sceneId = hierarchy.activeScene?.id ?? null;
      hierarchy.updateCollection((col) =>
        applyControlPatchToCollection(col, sceneId, generation.controls, { [key]: value }, { scope: "scene" }),
      );
    },
    [generation.controls, hierarchy],
  );
  const handlePatchImage = useCallback(
    (key: string, filename: string, sha256: string | null) => {
      const sceneId = hierarchy.activeScene?.id ?? null;
      hierarchy.updateCollection((col) =>
        applyControlPatchToCollection(
          col,
          sceneId,
          generation.controls,
          { [key]: filename.trim() ? filename : undefined },
          { scope: "scene", assetPatch: { [key]: filename.trim() ? sha256 : null } },
        ),
      );
    },
    [generation.controls, hierarchy],
  );
  const handlePromoteControl = useCallback(
    (key: string) => {
      const sceneId = hierarchy.activeScene?.id ?? null;
      hierarchy.updateCollection((col) => promoteSceneControlToCollection(col, sceneId, generation.controls, key));
      notify(tr("studio.sharedParamSaved", "Saved as a shared collection parameter"));
    },
    [generation.controls, hierarchy, notify, tr],
  );
  const handleResetOverride = useCallback(
    (key: string, layer: "scene" | "collection") => {
      const sceneId = hierarchy.activeScene?.id ?? null;
      hierarchy.updateCollection((col) =>
        resetControlOverrideAtLayer(col, sceneId, generation.controls, key, layer),
      );
    },
    [generation.controls, hierarchy],
  );
  const handleSaveSamplingDefaults = useCallback(() => {
    const patch = buildSamplingDefaultsPatch(
      generation.controls,
      compiler.compiled.effectiveControls,
      hierarchy.activeCollection,
      hierarchy.activeScene,
    );
    if (Object.keys(patch).length === 0) return;
    hierarchy.updateCollection((col) =>
      applyControlPatchToCollection(col, null, generation.controls, patch, { scope: "collection" }),
    );
    notify(tr("studio.samplingDefaultsSaved", "Saved sampling & canvas settings as collection defaults"));
  }, [compiler.compiled.effectiveControls, generation.controls, hierarchy, notify, tr]);
  const handleInsertPositiveTags = useCallback(
    (rawTags: readonly string[], sectionTitle?: string) => {
      const clean = rawTags.map((t) => t.trim()).filter(Boolean);
      if (clean.length === 0) return;
      const fallback = tr("studio.baseTags", "Base tags");
      hierarchy.updateActiveScene((sc) => insertPositiveTagsIntoScene(sc, clean, sectionTitle, fallback));
      notify(tr("studio.tagsInserted", "Added {count} tags to the current scene", { count: clean.length }));
    },
    [hierarchy, notify, tr],
  );
  const handleInsertNegativeTags = useCallback(
    (rawTags: readonly string[]) => {
      const clean = rawTags.map((t) => t.trim()).filter(Boolean);
      if (clean.length === 0) return;
      hierarchy.updateActiveScene((sc) => ({ ...sc, negative: appendUniqueTagTokens(sc.negative, clean) }));
      notify(tr("studio.tagsInserted", "Added {count} negative tags", { count: clean.length }));
    },
    [hierarchy, notify, tr],
  );
  const handleApplySceneTagGroups = useCallback(
    (groups: SceneTagGroups) => {
      hierarchy.updateCollection((col) => applySceneTagGroupsToCollection(col, groups, locale === "zh-CN"));
      setSubView("compose");
      notify(tr("studio.groupsApplied", "Imported the suggested tag groups into this scene"));
    },
    [hierarchy, locale, notify, tr],
  );
  const subViewOptions: ReadonlyArray<{
    readonly value: StudioSubView;
    readonly label: string;
    readonly icon: React.ReactNode;
  }> = [
    { value: "compose", label: tr("studio.compose", "Prompt editor"), icon: <FileText className="h-3.5 w-3.5" /> },
    { value: "discover", label: tr("studio.discover", "Tags & dictionary"), icon: <Sparkles className="h-3.5 w-3.5" /> },
  ];
  if (hierarchy.loading && !hierarchy.activeCollection) {
    return (
      <div className="studio-loading-screen">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{tr("studio.loadingWorkspace", "Loading Studio workspace…")}</span>
      </div>
    );
  }

  return (
    <TooltipProvider>
      <div className="studio-ide-root">
        {notice ? (
          <div role="status" className={cn("studio-toast", notice.tone === "error" && "studio-toast--error")}>
            <span>{notice.message}</span>
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => setNotice(null)}
              className="studio-icon-btn studio-icon-btn--tiny"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : null}
        {railOpen ? (
          <CollectionHierarchyRail
            collections={hierarchy.collections}
            activeCollection={hierarchy.activeCollection}
            saving={hierarchy.saving}
            onSelectCollection={(id) => void hierarchy.selectCollection(id)}
            onCreateCollection={() =>
              void hierarchy
                .createNewCollection(tr("studio.newCollection", "New collection"), generation.effectiveWorkflowName || undefined)
                .catch((err) => notify(formatWorkbenchErrorMessage(err), "error"))
            }
            onDuplicateCollection={() => {
              const baseTitle = hierarchy.activeCollection?.title ?? "Collection";
              const copyTitle = tr("studio.collectionCopy", "{name} (copy)", { name: baseTitle });
              void hierarchy
                .duplicateActiveCollection(copyTitle)
                .then(() => notify(tr("studio.duplicatedCollection", "Duplicated the current collection.")))
                .catch((err) => notify(formatWorkbenchErrorMessage(err), "error"));
            }}
            onDeleteCollection={(id) =>
              void hierarchy
                .deleteCollectionById(id)
                .then(() => notify(tr("studio.collectionDeleted", "Collection deleted.")))
                .catch((err) => notify(formatWorkbenchErrorMessage(err), "error"))
            }
            onChangeCollection={hierarchy.updateCollection}
            onSelectScene={hierarchy.selectScene}
            onAddScene={(folderId) => {
              const count = (hierarchy.activeCollection?.scenes.length ?? 0) + 1;
              hierarchy.addScene(tr("studio.numberedScene", "Scene {count}", { count }), folderId);
            }}
            onDuplicateScene={(sceneId) => {
              const src = hierarchy.activeCollection?.scenes.find((s) => s.id === sceneId);
              const copyTitle = tr("studio.collectionCopy", "{name} (copy)", { name: src?.title ?? "Scene" });
              hierarchy.duplicateScene(sceneId, copyTitle);
            }}
            onDeleteScene={hierarchy.deleteScene}
            onReorderScene={hierarchy.reorderScene}
            onOpenSharedDrawer={() => setModals((prev) => ({ ...prev, sharedDrawerOpen: true }))}
            onOpenPresets={() => setModals((prev) => ({ ...prev, presetsOpen: true }))}
            onOpenBundle={() => setModals((prev) => ({ ...prev, bundleOpen: true }))}
          />
        ) : null}
        <main className="studio-center-column">
          <header className="studio-subview-bar">
            <div className="studio-subview-bar__left">
              <Button
                size="icon-sm"
                variant={railOpen ? "secondary" : "ghost"}
                aria-label={tr("shell.toggleSidebar", "Toggle Sidebar")}
                aria-pressed={railOpen}
                onClick={() => setLayoutUi((prev) => ({ ...prev, railOpen: !prev.railOpen }))}
              >
                <PanelLeft className="h-3.5 w-3.5" />
              </Button>
              <SegmentedControl
                size="sm"
                value={subView}
                onValueChange={setSubView}
                options={subViewOptions}
                aria-label={tr("studio.subViews", "Studio views")}
              />
            </div>
            <div className="studio-subview-bar__right">
              {hierarchy.activeCollection ? (
                <span className="studio-active-col-label">{hierarchy.activeCollection.title}</span>
              ) : null}
              {onNavigateTab ? (
                <Button size="sm" variant="ghost" onClick={() => onNavigateTab("runs")}>
                  <History className="h-3.5 w-3.5" />
                  <span>{tr("nav.history", "Runs")}</span>
                </Button>
              ) : null}
              {onOpenSettings ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={tr("prefs.title", "Settings")}
                  onClick={onOpenSettings}
                >
                  <Settings className="h-3.5 w-3.5" />
                </Button>
              ) : null}
            </div>
          </header>
          <div className="studio-center-body">
            {subView === "compose" ? (
              hierarchy.activeCollection && hierarchy.activeScene && !hierarchy.loadingCollection ? (
                <ScenePromptEditor
                  collection={hierarchy.activeCollection}
                  scene={hierarchy.activeScene}
                  compiled={compiler.compiled}
                  compiling={compiler.compiling}
                  compileError={compiler.compileError}
                  translations={compiler.translations}
                  diagnostics={compiler.diagnostics}
                  tokenEntriesById={compiler.tokenEntriesById}
                  inheritedEntries={compiler.inheritedEntries}
                  diagnosticsByTokenId={compiler.diagnosticsByTokenId}
                  rulesById={compiler.rulesById}
                  lintEnabled={compiler.lintEnabled}
                  redactNsfw={redactNsfw}
                  canUndo={hierarchy.canUndo}
                  canRedo={hierarchy.canRedo}
                  revisionConflict={hierarchy.revisionConflict}
                  onToggleLint={compiler.setLintEnabled}
                  onToggleRedactNsfw={(next) => setLayoutUi((prev) => ({ ...prev, redactNsfw: next }))}
                  onUndo={hierarchy.undo}
                  onRedo={hierarchy.redo}
                  onReloadFromServer={() => void hierarchy.reloadFromServer()}
                  onForceSaveOverwrite={() => void hierarchy.forceSaveOverwrite()}
                  onOpenSharedDrawer={() => setModals((prev) => ({ ...prev, sharedDrawerOpen: true }))}
                  onOpenRulesModal={() => setModals((prev) => ({ ...prev, lintRulesOpen: true }))}
                  onUpdateScene={hierarchy.updateActiveScene}
                  onApplyServerCollection={hierarchy.applyServerCollection}
                  onWhitelistTag={(tag) => {
                    void compiler.whitelistTag(tag).then((entry) => {
                      if (entry) {
                        notify(tr("studio.tagAllowlisted", "Added to the allowlist: {tag}", { tag: entry.tag }));
                      }
                    });
                  }}
                  onNotify={notify}
                />
              ) : hierarchy.loadingCollection ? (
                <div className="studio-loading-screen">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{tr("studio.loadingWorkspace", "Loading collection…")}</span>
                </div>
              ) : (
                <div className="studio-fallback-empty">
                  <p>{tr("studio.workspaceLoadFailed", "Could not load the collection or workspace")}</p>
                  <div className="flex items-center gap-2">
                    <Button size="sm" variant="primary" onClick={() => void hierarchy.reloadWorkspace()}>
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>{tr("studio.retry", "Retry")}</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        void hierarchy
                          .createNewCollection(tr("studio.newCollection", "New collection"))
                          .catch((err) => notify(formatWorkbenchErrorMessage(err), "error"))
                      }
                    >
                      <FolderPlus className="h-3.5 w-3.5" />
                      <span>{tr("studio.newCollection", "New collection")}</span>
                    </Button>
                  </div>
                </div>
              )
            ) : (
              <Suspense
                fallback={
                  <div className="studio-loading-screen">
                    <Loader2 className="h-4 w-4 animate-spin" />
                  </div>
                }
              >
                <LazyTagDiscoveryView
                  onInsertPositiveTags={handleInsertPositiveTags}
                  onInsertNegativeTags={handleInsertNegativeTags}
                  onApplySceneTagGroups={handleApplySceneTagGroups}
                  onCustomTagsChanged={compiler.refreshCompile}
                  onNotify={notify}
                />
              </Suspense>
            )}
          </div>
        </main>
        <LivePreviewStage
          collection={hierarchy.activeCollection}
          scene={hierarchy.activeScene}
          preset={hierarchy.activePreset}
          workflows={generation.workflows}
          workflowName={generation.effectiveWorkflowName}
          controls={generation.controls}
          effectiveControls={compiler.compiled.effectiveControls}
          activeComputeTarget={generation.activeComputeTarget}
          batchCount={generation.batchCount}
          inspectorOpen={inspectorOpen}
          submitting={generation.submitting}
          isRunning={generation.isRunning}
          liveProgress={generation.liveProgress}
          livePreviewUrl={generation.livePreviewUrl}
          latestRun={generation.latestRun}
          completedOutputs={generation.completedOutputs}
          lastNodeFailure={generation.lastNodeFailure}
          onClearNodeFailure={generation.clearNodeFailure}
          onChangeBatchCount={generation.setBatchCount}
          onToggleInspector={() => setLayoutUi((prev) => ({ ...prev, inspectorOpen: !prev.inspectorOpen }))}
          onRun={() => void generation.submitSingleOrQuickSweep()}
          onCancel={() => void generation.cancelActiveGeneration()}
          onNavigateTab={onNavigateTab}
          onNotify={notify}
        />
        {inspectorOpen ? (
          <WorkflowInspectorPanel
            workflows={generation.workflows}
            workflowName={generation.effectiveWorkflowName}
            controls={generation.controls}
            effectiveControls={compiler.compiled.effectiveControls}
            controlProvenance={compiler.compiled.controlProvenance}
            inputAssets={inputAssets}
            collection={hierarchy.activeCollection}
            scene={hierarchy.activeScene}
            checkpointChoices={generation.checkpointChoices}
            loraChoices={generation.loraChoices}
            randomSeed={generation.randomSeed}
            pinnedSeed={generation.pinnedSeed}
            onSelectWorkflow={(name) => {
              generation.setSelectedWorkflowOverride(name);
              if (hierarchy.activeCollection) {
                hierarchy.updateCollection((col) => ({ ...col, workflowName: name }));
              }
            }}
            onChangeRandomSeed={generation.setRandomSeed}
            onChangePinnedSeed={generation.setPinnedSeed}
            onPatchControl={handlePatchControl}
            onPatchImage={handlePatchImage}
            onPromoteToCollection={handlePromoteControl}
            onResetOverride={handleResetOverride}
            onSaveSamplingDefaults={handleSaveSamplingDefaults}
            onNotify={notify}
          />
        ) : null}
        {hierarchy.activeCollection && modals.sharedDrawerOpen ? (
          <Suspense fallback={null}>
            <LazyCollectionSharedDrawer
              open={modals.sharedDrawerOpen}
              onOpenChange={(open) => setModals((prev) => ({ ...prev, sharedDrawerOpen: open }))}
              collection={hierarchy.activeCollection}
              presets={hierarchy.storedPresets}
              workflows={generation.workflows}
              controls={generation.controls}
              checkpointChoices={generation.checkpointChoices}
              loraChoices={generation.loraChoices}
              translations={compiler.translations}
              onChangeCollection={hierarchy.updateCollection}
              onOpenPresets={() => setModals((prev) => ({ ...prev, presetsOpen: true }))}
            />
          </Suspense>
        ) : null}
        {modals.presetsOpen ? (
          <Suspense fallback={null}>
            <LazyPresetLibraryModal
              open={modals.presetsOpen}
              onOpenChange={(open) => setModals((prev) => ({ ...prev, presetsOpen: open }))}
              presets={hierarchy.storedPresets}
              activePresetId={hierarchy.activeCollection?.basePresetId}
              loraChoices={generation.loraChoices}
              onApplyPresetToCollection={(presetId) =>
                hierarchy.updateCollection((col) => ({ ...col, basePresetId: presetId }))
              }
              onSavePreset={hierarchy.savePreset}
              onDeletePreset={hierarchy.deletePreset}
              onNotify={notify}
            />
          </Suspense>
        ) : null}
        {modals.bundleOpen ? (
          <Suspense fallback={null}>
            <LazyBundleImportExportModal
              open={modals.bundleOpen}
              onOpenChange={(open) => setModals((prev) => ({ ...prev, bundleOpen: open }))}
              collections={hierarchy.collections}
              presetsCount={hierarchy.storedPresets.length}
              onExportBundle={hierarchy.exportBundle}
              onImportBundle={hierarchy.importBundle}
              onNotify={notify}
            />
          </Suspense>
        ) : null}
        {modals.lintRulesOpen ? (
          <Suspense fallback={null}>
            <LazyLintRulesModal
              open={modals.lintRulesOpen}
              onOpenChange={(open) => setModals((prev) => ({ ...prev, lintRulesOpen: open }))}
              lintRules={compiler.lintRules}
              onSaveLintRules={compiler.saveLintRules}
              onNotify={notify}
            />
          </Suspense>
        ) : null}
      </div>
    </TooltipProvider>
  );
}
