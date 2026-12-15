import * as React from "react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderPlus, Loader2, RefreshCw, X } from "lucide-react";
import type { SceneTagGroups } from "@comfy-workbench/protocol";
import { AppearanceProvider, extractAppearance, useAppearance } from "../../../infra/appearance";
import { useWorkspaceNavigation, type WorkspaceTab } from "../../../infra/navigation";
import { useOpQuery } from "../../../infra/query";
import { splitCommaTags } from "../../../infra/tagSyntax";
import { Button, Sidebar, TooltipProvider, cn } from "../../../ui";
import { useCollectionHierarchy, type StudioNotice } from "../hooks/useCollectionHierarchy";
import { usePreviewCompiler } from "../hooks/usePreviewCompiler";
import { useStudioGeneration } from "../hooks/useStudioGeneration";
import { useStudioInboundDraft } from "../hooks/useStudioInboundDraft";
import { useStudioShortcuts } from "../hooks/useStudioShortcuts";
import {
  appendUniqueTagTokens,
  applySceneTagGroupsToCollection,
  insertPositiveTagsIntoScene,
} from "../model/studioDocument";
import { formatWorkbenchErrorMessage, useStudioText } from "../model/studioText";
import {
  applyControlPatchToCollection,
  buildSamplingDefaultsPatch,
  findWorkflowControl,
  promoteSceneControlToCollection,
  resetControlOverrideAtLayer,
  resolveEffectiveInputAssets,
} from "../model/workflowBindings";
import { CollectionHierarchyRail } from "./CollectionHierarchyRail";
import { LivePreviewStage } from "./LivePreviewStage";
import { ScenePromptEditor } from "./ScenePromptEditor";
import { StudioComposeToolbar, type StudioSubView } from "./StudioComposeToolbar";
import { StudioLazyModals, type StudioModalVisibilityState } from "./StudioLazyModals";
import { WorkflowInspectorPanel } from "./WorkflowInspectorPanel";
import "@/styles/domains/studio.css";

const LazyTagDiscoveryView = lazy(() =>
  import("./TagDiscoveryView").then((m) => ({ default: m.TagDiscoveryView })),
);
const LazyNativeGalleryView = lazy(() =>
  import("./NativeGalleryView").then((m) => ({ default: m.NativeGalleryView })),
);
const LazyNativeModelLibrary = lazy(() =>
  import("./NativeModelLibrary").then((m) => ({ default: m.NativeModelLibrary })),
);

export interface StudioWorkspaceViewProps {
  onOpenSettings?: () => void;
  onNavigateTab?: (tab: WorkspaceTab) => void;
}

export function StudioWorkspaceView(props: StudioWorkspaceViewProps): React.JSX.Element {
  const { onOpenSettings, onNavigateTab } = props;
  const { t } = useStudioText();
  const parentAppearance = useAppearance();
  const configQuery = useOpQuery("config.list", {});
  const resolvedAppearance = useMemo(
    () =>
      configQuery.data && configQuery.data.length > 0
        ? extractAppearance(configQuery.data)
        : parentAppearance,
    [configQuery.data, parentAppearance],
  );

  const {
    studioRailToggleTick,
    inboundDraft,
    consumeInboundDraft,
    sendToVision,
    notify: navNotify,
    hasNotifier,
    setActiveTab,
  } = useWorkspaceNavigation();

  const [subView, setSubView] = useState<StudioSubView>("compose");
  const [layoutUi, setLayoutUi] = useState({
    railOpen: true,
    inspectorOpen: true,
    redactNsfw: false,
    lastRailToggleTick: studioRailToggleTick,
  });
  const [modals, setModals] = useState<StudioModalVisibilityState>({
    sharedDrawerOpen: false,
    presetsOpen: false,
    bundleOpen: false,
    lintRulesOpen: false,
    swapCharacterOpen: false,
  });
  const [notice, setNotice] = useState<StudioNotice | null>(null);
  const [workflowHint, setWorkflowHint] = useState("");

  if (studioRailToggleTick !== layoutUi.lastRailToggleTick) {
    setLayoutUi((prev) => ({
      ...prev,
      railOpen: !prev.railOpen,
      lastRailToggleTick: studioRailToggleTick,
    }));
  }

  const { railOpen, inspectorOpen, redactNsfw } = layoutUi;
  const patchModals = useCallback(
    (patch: Partial<StudioModalVisibilityState>) => setModals((prev) => ({ ...prev, ...patch })),
    [],
  );

  const navigateTab = useCallback(
    (tab: WorkspaceTab) => {
      if (onNavigateTab) {
        onNavigateTab(tab);
      } else {
        setActiveTab(tab);
      }
    },
    [onNavigateTab, setActiveTab],
  );

  const noticeSeqRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notify = useCallback(
    (message: string, tone: "default" | "error" = "default") => {
      if (hasNotifier()) {
        navNotify(message, tone);
        return;
      }
      if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
      const id = ++noticeSeqRef.current;
      setNotice({ id, message, tone });
      noticeTimerRef.current = setTimeout(() => {
        setNotice((cur) => (cur?.id === id ? null : cur));
        noticeTimerRef.current = null;
      }, 4200);
    },
    [hasNotifier, navNotify],
  );

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const defaultSectionTitles = useMemo(
    () => [
      t("studio.defaultSectionFraming"),
      t("studio.defaultSectionPose"),
      t("studio.defaultSectionExpression"),
      t("studio.defaultSectionLighting"),
    ],
    [t],
  );

  const hierarchy = useCollectionHierarchy({
    onNotify: notify,
    starterTitle: t("studio.starterCollection"),
    starterSceneTitle: t("studio.starterScene"),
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
    workflowMissingMessage: t("studio.workflowNotSelected"),
    onNotify: notify,
  });

  if (generation.effectiveWorkflowName && generation.effectiveWorkflowName !== workflowHint) {
    setWorkflowHint(generation.effectiveWorkflowName);
  }

  const switchToCompose = useCallback(() => setSubView("compose"), []);
  const { handleRestoreRunFromStage } = useStudioInboundDraft({
    inboundDraft,
    consumeInboundDraft,
    hierarchy,
    generation,
    onSwitchToCompose: switchToCompose,
    onNotify: notify,
  });

  useStudioShortcuts({
    isRunning: generation.isRunning,
    submitting: generation.submitting,
    onRun: () => void generation.submitSingleOrQuickSweep(),
    onUndo: hierarchy.undo,
    onRedo: hierarchy.redo,
  });

  const inputAssets = useMemo(
    () =>
      resolveEffectiveInputAssets(
        hierarchy.activeCollection,
        hierarchy.activeScene,
        generation.controls,
      ),
    [generation.controls, hierarchy.activeCollection, hierarchy.activeScene],
  );

  const handlePatchControl = useCallback(
    (key: string, value: unknown) => {
      const sceneId = hierarchy.activeScene?.id ?? null;
      hierarchy.updateCollection((col) =>
        applyControlPatchToCollection(
          col,
          sceneId,
          generation.controls,
          { [key]: value },
          { scope: "scene" },
        ),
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

  const handleUseGalleryImageAsInput = useCallback(
    (filename: string, sha256: string) => {
      const firstImageCtrl = generation.controls.find((c) => c.kind === "image");
      const key = firstImageCtrl ? firstImageCtrl.key : "image";
      handlePatchImage(key, filename, sha256);
      setSubView("compose");
    },
    [generation.controls, handlePatchImage],
  );

  const handleSendGalleryPromptToScene = useCallback(
    (positive: string, negative: string) => {
      const posTags = splitCommaTags(positive);
      const negTags = splitCommaTags(negative);
      if (posTags.length === 0 && negTags.length === 0) return;
      const gallerySectionTitle = t("studio.galleryExtracted");
      const fallbackTitle = t("studio.baseTags");
      hierarchy.updateActiveScene((sc) => {
        const withPos =
          posTags.length > 0
            ? insertPositiveTagsIntoScene(sc, posTags, gallerySectionTitle, fallbackTitle)
            : sc;
        return negTags.length > 0
          ? { ...withPos, negative: appendUniqueTagTokens(withPos.negative, negTags) }
          : withPos;
      });
      setSubView("compose");
      notify(t("studio.imagePromptAppended"));
    },
    [hierarchy, notify, t],
  );

  const handleBindModelFromLibrary = useCallback(
    (slot: "checkpoint" | "characterLora" | "styleLora", modelName: string) => {
      const matched = findWorkflowControl(generation.controls, slot);
      const patchKey = matched ? matched.key : slot;
      hierarchy.updateCollection((col) =>
        applyControlPatchToCollection(
          col,
          null,
          generation.controls,
          { [patchKey]: modelName },
          { scope: "collection" },
        ),
      );
    },
    [generation.controls, hierarchy],
  );

  const handlePromoteControl = useCallback(
    (key: string) => {
      const sceneId = hierarchy.activeScene?.id ?? null;
      hierarchy.updateCollection((col) =>
        promoteSceneControlToCollection(col, sceneId, generation.controls, key),
      );
      notify(t("studio.sharedParamSaved"));
    },
    [generation.controls, hierarchy, notify, t],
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
      applyControlPatchToCollection(col, null, generation.controls, patch, {
        scope: "collection",
      }),
    );
    notify(t("studio.samplingDefaultsSaved"));
  }, [compiler.compiled.effectiveControls, generation.controls, hierarchy, notify, t]);

  const handleInsertPositiveTags = useCallback(
    (rawTags: readonly string[], sectionTitle?: string) => {
      const clean = rawTags.map((item) => item.trim()).filter(Boolean);
      if (clean.length === 0) return;
      const fallback = t("studio.baseTags");
      hierarchy.updateActiveScene((sc) =>
        insertPositiveTagsIntoScene(sc, clean, sectionTitle, fallback),
      );
      notify(t("studio.tagsInserted", { count: clean.length }));
    },
    [hierarchy, notify, t],
  );

  const handleInsertNegativeTags = useCallback(
    (rawTags: readonly string[]) => {
      const clean = rawTags.map((item) => item.trim()).filter(Boolean);
      if (clean.length === 0) return;
      hierarchy.updateActiveScene((sc) => ({
        ...sc,
        negative: appendUniqueTagTokens(sc.negative, clean),
      }));
      notify(t("studio.tagsInserted", { count: clean.length }));
    },
    [hierarchy, notify, t],
  );

  const handleApplySceneTagGroups = useCallback(
    (groups: SceneTagGroups) => {
      hierarchy.updateCollection((col) =>
        applySceneTagGroupsToCollection(col, groups, {
          composition: t("studio.defaultSectionFraming"),
          pose: t("studio.defaultSectionPose"),
          lighting: t("studio.defaultSectionLighting"),
        }),
      );
      setSubView("compose");
      notify(t("studio.groupsApplied"));
    },
    [hierarchy, notify, t],
  );

  if (hierarchy.loading && !hierarchy.activeCollection) {
    return (
      <div className="studio-loading-screen">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t("studio.loadingWorkspace")}</span>
      </div>
    );
  }

  return (
    <AppearanceProvider value={resolvedAppearance}>
      <TooltipProvider>
        <div className="studio-ide-root">
          {notice ? (
            <div
              role="status"
              className={cn("studio-toast", notice.tone === "error" && "studio-toast--error")}
            >
              <span>{notice.message}</span>
              <button
                type="button"
                aria-label={t("studio.dismissNotice")}
                onClick={() => setNotice(null)}
                className="studio-icon-btn studio-icon-btn--tiny"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ) : null}

          <Sidebar open={railOpen} width={244} className="studio-rail-sidebar">
            <CollectionHierarchyRail
              collections={hierarchy.collections}
              activeCollection={hierarchy.activeCollection}
              saving={hierarchy.saving}
              onSelectCollection={(id) => void hierarchy.selectCollection(id)}
              onCreateCollection={() =>
                void hierarchy
                  .createNewCollection(
                    t("studio.newCollection"),
                    generation.effectiveWorkflowName || undefined,
                  )
                  .catch((err) => notify(formatWorkbenchErrorMessage(err), "error"))
              }
              onDuplicateCollection={() => {
                const baseTitle = hierarchy.activeCollection?.title ?? t("studio.collectionScope");
                const copyTitle = t("studio.collectionCopy", { name: baseTitle });
                void hierarchy
                  .duplicateActiveCollection(copyTitle)
                  .then(() => notify(t("studio.duplicatedCollection")))
                  .catch((err) => notify(formatWorkbenchErrorMessage(err), "error"));
              }}
              onOpenSwapCharacter={() => patchModals({ swapCharacterOpen: true })}
              onDeleteCollection={(id) =>
                void hierarchy
                  .deleteCollectionById(id)
                  .then(() => notify(t("studio.collectionDeleted")))
                  .catch((err) => notify(formatWorkbenchErrorMessage(err), "error"))
              }
              onChangeCollection={hierarchy.updateCollection}
              onSelectScene={hierarchy.selectScene}
              onAddScene={(folderId) => {
                const count = (hierarchy.activeCollection?.scenes.length ?? 0) + 1;
                hierarchy.addScene(t("studio.numberedScene", { count }), folderId);
              }}
              onDuplicateScene={(sceneId) => {
                const src = hierarchy.activeCollection?.scenes.find((s) => s.id === sceneId);
                const copyTitle = t("studio.collectionCopy", {
                  name: src?.title ?? t("studio.sceneScope"),
                });
                hierarchy.duplicateScene(sceneId, copyTitle);
              }}
              onDeleteScene={hierarchy.deleteScene}
              onReorderScene={hierarchy.reorderScene}
              onOpenSharedDrawer={() => patchModals({ sharedDrawerOpen: true })}
              onOpenPresets={() => patchModals({ presetsOpen: true })}
              onOpenBundle={() => patchModals({ bundleOpen: true })}
            />
          </Sidebar>

          <main className="studio-center-column">
            <StudioComposeToolbar
              subView={subView}
              onChangeSubView={setSubView}
              activeCollectionTitle={hierarchy.activeCollection?.title}
              showHistoryAction={Boolean(onNavigateTab)}
              onOpenHistory={() => navigateTab("runs")}
              onOpenSettings={onOpenSettings}
            />

            <div className="studio-center-body">
              {subView === "compose" ? (
                hierarchy.activeCollection &&
                hierarchy.activeScene &&
                !hierarchy.loadingCollection ? (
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
                    onToggleRedactNsfw={(next) =>
                      setLayoutUi((prev) => ({ ...prev, redactNsfw: next }))
                    }
                    onUndo={hierarchy.undo}
                    onRedo={hierarchy.redo}
                    onReloadFromServer={() => void hierarchy.reloadFromServer()}
                    onForceSaveOverwrite={() => void hierarchy.forceSaveOverwrite()}
                    onOpenSharedDrawer={() => patchModals({ sharedDrawerOpen: true })}
                    onOpenRulesModal={() => patchModals({ lintRulesOpen: true })}
                    onUpdateScene={hierarchy.updateActiveScene}
                    onApplyServerCollection={hierarchy.applyServerCollection}
                    onWhitelistTag={(tag) => {
                      void compiler.whitelistTag(tag).then((entry) => {
                        if (entry) {
                          notify(t("studio.tagAllowlisted", { tag: entry.tag }));
                        }
                      });
                    }}
                    onNotify={notify}
                  />
                ) : hierarchy.loadingCollection ? (
                  <div className="studio-loading-screen">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>{t("studio.loadingWorkspace")}</span>
                  </div>
                ) : (
                  <div className="studio-fallback-empty">
                    <p>{t("studio.workspaceLoadFailed")}</p>
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => void hierarchy.reloadWorkspace()}
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        <span>{t("studio.retry")}</span>
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() =>
                          void hierarchy
                            .createNewCollection(t("studio.newCollection"))
                            .catch((err) => notify(formatWorkbenchErrorMessage(err), "error"))
                        }
                      >
                        <FolderPlus className="h-3.5 w-3.5" />
                        <span>{t("studio.newCollection")}</span>
                      </Button>
                    </div>
                  </div>
                )
              ) : subView === "discover" ? (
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
              ) : subView === "gallery" ? (
                <Suspense
                  fallback={
                    <div className="studio-loading-screen">
                      <Loader2 className="h-4 w-4 animate-spin" />
                    </div>
                  }
                >
                  <LazyNativeGalleryView
                    onSendToVision={sendToVision}
                    onSendPromptToScene={handleSendGalleryPromptToScene}
                    onUseAsWorkflowInput={handleUseGalleryImageAsInput}
                    onNotify={notify}
                  />
                </Suspense>
              ) : (
                <Suspense
                  fallback={
                    <div className="studio-loading-screen">
                      <Loader2 className="h-4 w-4 animate-spin" />
                    </div>
                  }
                >
                  <LazyNativeModelLibrary
                    collection={hierarchy.activeCollection}
                    onBindModel={handleBindModelFromLibrary}
                    onModelsRefreshed={() => void generation.refreshModelsCatalog()}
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
            inputAssets={inputAssets}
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
            onPatchImage={handlePatchImage}
            onPinSeed={(seed) => {
              generation.setRandomSeed(false);
              generation.setPinnedSeed(seed);
            }}
            onRestoreRun={handleRestoreRunFromStage}
            onSendToVision={sendToVision}
            onToggleInspector={() =>
              setLayoutUi((prev) => ({ ...prev, inspectorOpen: !prev.inspectorOpen }))
            }
            onRun={() => void generation.submitSingleOrQuickSweep()}
            onCancel={() => void generation.cancelActiveGeneration()}
            onNavigateTab={navigateTab}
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

          <StudioLazyModals
            modals={modals}
            onPatchModals={patchModals}
            collections={hierarchy.collections}
            activeCollection={hierarchy.activeCollection}
            storedPresets={hierarchy.storedPresets}
            workflows={generation.workflows}
            controls={generation.controls}
            checkpointChoices={generation.checkpointChoices}
            loraChoices={generation.loraChoices}
            translations={compiler.translations}
            lintRules={compiler.lintRules}
            onChangeCollection={hierarchy.updateCollection}
            onConfirmSwapCharacter={async (swapped) => {
              await hierarchy.saveCustomCollection(swapped);
              notify(t("studio.swappedCreated", { name: swapped.title }));
            }}
            onSavePreset={hierarchy.savePreset}
            onDeletePreset={hierarchy.deletePreset}
            onExportBundle={hierarchy.exportBundle}
            onImportBundle={hierarchy.importBundle}
            onSaveLintRules={compiler.saveLintRules}
            onNotify={notify}
          />
        </div>
      </TooltipProvider>
    </AppearanceProvider>
  );
}
