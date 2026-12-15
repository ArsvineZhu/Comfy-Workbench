import * as React from "react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Boxes,
  FileText,
  FolderPlus,
  History,
  Images,
  Loader2,
  RefreshCw,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import type { RunView, SceneTagGroups } from "@comfy-workbench/protocol";
import {
  useWorkspaceNavigation,
  type StudioInboundDraft,
  type WorkspaceTab,
} from "../../../infra/navigation";
import { Button, SegmentedControl, Sidebar, TooltipProvider, cn } from "../../../ui";
import { useCollectionHierarchy, type StudioNotice } from "../hooks/useCollectionHierarchy";
import { usePreviewCompiler } from "../hooks/usePreviewCompiler";
import { useStudioGeneration } from "../hooks/useStudioGeneration";
import {
  appendUniqueTagTokens,
  applySceneTagGroupsToCollection,
  buildSceneFromInboundDraft,
  insertPositiveTagsIntoScene,
  splitCommaTags,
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
import { WorkflowInspectorPanel } from "./WorkflowInspectorPanel";
import "@/styles/domains/studio.css";

const LazyCollectionSharedDrawer = lazy(() =>
  import("./CollectionSharedDrawer").then((m) => ({ default: m.CollectionSharedDrawer })),
);
const LazyTagDiscoveryView = lazy(() =>
  import("./TagDiscoveryView").then((m) => ({ default: m.TagDiscoveryView })),
);
const LazyNativeGalleryView = lazy(() =>
  import("./NativeGalleryView").then((m) => ({ default: m.NativeGalleryView })),
);
const LazyNativeModelLibrary = lazy(() =>
  import("./NativeModelLibrary").then((m) => ({ default: m.NativeModelLibrary })),
);
const LazySwapCharacterModal = lazy(() =>
  import("./SwapCharacterModal").then((m) => ({ default: m.SwapCharacterModal })),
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

type StudioSubView = "compose" | "discover" | "gallery" | "models";

interface StudioModalVisibilityState {
  readonly sharedDrawerOpen: boolean;
  readonly presetsOpen: boolean;
  readonly bundleOpen: boolean;
  readonly lintRulesOpen: boolean;
  readonly swapCharacterOpen: boolean;
}

export interface StudioWorkspaceViewProps {
  onOpenSettings?: () => void;
  onNavigateTab?: (tab: WorkspaceTab) => void;
}

export function StudioWorkspaceView(props: StudioWorkspaceViewProps): React.JSX.Element {
  const { onOpenSettings, onNavigateTab } = props;
  const { t } = useStudioText();
  const {
    studioRailToggleTick,
    inboundDraft,
    consumeInboundDraft,
    sendToVision,
    notify: navNotify,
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
      if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
      const id = ++noticeSeqRef.current;
      setNotice({ id, message, tone });
      navNotify(message, tone);
      noticeTimerRef.current = setTimeout(() => {
        setNotice((cur) => (cur?.id === id ? null : cur));
        noticeTimerRef.current = null;
      }, 4200);
    },
    [navNotify],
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

  const inboundLabels = useMemo(
    () => ({
      restoredPrefix: t("studio.restoredRunPrefix"),
      restoredFallbackTitle: t("studio.runHistoryFallback"),
      restoredSectionTitle: t("studio.restoredPrompt"),
      importedSceneTitle: t("studio.importedScene"),
      importedSectionTitle: t("studio.importedTags"),
    }),
    [t],
  );

  const applyDraftIntoWorkspace = useCallback(
    async (draft: Omit<StudioInboundDraft, "id">) => {
      if (
        draft.collectionId &&
        hierarchy.activeCollection?.id !== draft.collectionId &&
        hierarchy.collections.some((c) => c.id === draft.collectionId)
      ) {
        await hierarchy.selectCollection(draft.collectionId);
      }

      const wfName =
        draft.workflowName ||
        hierarchy.activeCollection?.workflowName ||
        generation.effectiveWorkflowName ||
        "";
      const targetControls = wfName
        ? await generation.fetchControlsForWorkflow(wfName)
        : generation.controls;

      if (draft.workflowName) {
        generation.setSelectedWorkflowOverride(draft.workflowName);
      }
      if (typeof draft.batchSize === "number" && draft.batchSize >= 1) {
        generation.setBatchCount(draft.batchSize);
      }
      if (typeof draft.seedUsed === "number" && Number.isFinite(draft.seedUsed)) {
        generation.setRandomSeed(false);
        generation.setPinnedSeed(Math.trunc(draft.seedUsed));
      }

      const isDirectSceneJump = Boolean(
        draft.sceneId &&
        !draft.positive.trim() &&
        !draft.negative.trim() &&
        (!draft.overrides || Object.keys(draft.overrides).length === 0),
      );

      if (isDirectSceneJump && draft.sceneId) {
        const targetSceneId = draft.sceneId;
        hierarchy.updateCollection((col) =>
          col.scenes.some((s) => s.id === targetSceneId)
            ? { ...col, activeSceneId: targetSceneId }
            : col,
        );
        setSubView("compose");
        return;
      }

      hierarchy.updateCollection((col) => {
        const preset = col.basePresetId
          ? (hierarchy.storedPresets.find((sp) => sp.preset.id === col.basePresetId)?.preset ??
            null)
          : null;
        const createdScene = buildSceneFromInboundDraft(
          col,
          preset,
          targetControls,
          draft,
          inboundLabels,
        );
        return {
          ...col,
          ...(draft.workflowName ? { workflowName: draft.workflowName } : {}),
          activeSceneId: createdScene.id,
          scenes: [...col.scenes, createdScene],
        };
      });
      setSubView("compose");
      notify(draft.source === "history" ? t("studio.restoredScene") : t("studio.importedPrompt"));
    },
    [generation, hierarchy, inboundLabels, notify, t],
  );

  const consumedDraftIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!inboundDraft || hierarchy.loading || !hierarchy.activeCollection) return;
    if (consumedDraftIdRef.current === inboundDraft.id) return;
    consumedDraftIdRef.current = inboundDraft.id;
    const snapshot = inboundDraft;
    void applyDraftIntoWorkspace(snapshot).finally(() => {
      consumeInboundDraft();
    });
  }, [
    applyDraftIntoWorkspace,
    consumeInboundDraft,
    hierarchy.activeCollection,
    hierarchy.loading,
    inboundDraft,
  ]);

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

  const handleRestoreRunFromStage = useCallback(
    (run: RunView) => {
      const eff =
        run.params["effectiveControls"] && typeof run.params["effectiveControls"] === "object"
          ? (run.params["effectiveControls"] as Record<string, unknown>)
          : undefined;
      const rawSeed = run.params["seed"] ?? run.params["seedUsed"];
      const seedUsed =
        typeof rawSeed === "number" && Number.isFinite(rawSeed) ? Math.trunc(rawSeed) : undefined;
      void applyDraftIntoWorkspace({
        title: run.title || run.workflowId,
        positive: run.positive,
        negative: run.negative,
        workflowName:
          typeof run.params["workflowName"] === "string"
            ? run.params["workflowName"]
            : run.workflowId,
        ...(eff ? { overrides: eff } : {}),
        ...(seedUsed !== undefined ? { seedUsed } : {}),
        source: "history",
      });
    },
    [applyDraftIntoWorkspace],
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

  const subViewOptions: ReadonlyArray<{
    readonly value: StudioSubView;
    readonly label: string;
    readonly icon: React.ReactNode;
  }> = [
    {
      value: "compose",
      label: t("studio.compose"),
      icon: <FileText className="h-3.5 w-3.5" />,
    },
    {
      value: "discover",
      label: t("studio.discover"),
      icon: <Sparkles className="h-3.5 w-3.5" />,
    },
    {
      value: "gallery",
      label: t("studio.gallery"),
      icon: <Images className="h-3.5 w-3.5" />,
    },
    {
      value: "models",
      label: t("studio.modelLibrary"),
      icon: <Boxes className="h-3.5 w-3.5" />,
    },
  ];

  if (hierarchy.loading && !hierarchy.activeCollection) {
    return (
      <div className="studio-loading-screen">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t("studio.loadingWorkspace")}</span>
      </div>
    );
  }

  return (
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
            onOpenSwapCharacter={() => setModals((prev) => ({ ...prev, swapCharacterOpen: true }))}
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
            onOpenSharedDrawer={() => setModals((prev) => ({ ...prev, sharedDrawerOpen: true }))}
            onOpenPresets={() => setModals((prev) => ({ ...prev, presetsOpen: true }))}
            onOpenBundle={() => setModals((prev) => ({ ...prev, bundleOpen: true }))}
          />
        </Sidebar>

        <main className="studio-center-column">
          <header className="studio-navigation-row studio-views-row studio-subview-bar">
            <div className="studio-subview-bar__left">
              <SegmentedControl
                size="sm"
                value={subView}
                onValueChange={setSubView}
                options={subViewOptions}
                aria-label={t("studio.subViews")}
              />
            </div>
            <div className="studio-subview-bar__right">
              {hierarchy.activeCollection ? (
                <span className="studio-active-col-label">{hierarchy.activeCollection.title}</span>
              ) : null}
              {onNavigateTab ? (
                <Button size="sm" variant="ghost" onClick={() => navigateTab("runs")}>
                  <History className="h-3.5 w-3.5" />
                  <span>{t("nav.history")}</span>
                </Button>
              ) : null}
              {onOpenSettings ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("prefs.title")}
                  onClick={onOpenSettings}
                >
                  <Settings className="h-3.5 w-3.5" />
                </Button>
              ) : null}
            </div>
          </header>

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
                  onOpenSharedDrawer={() =>
                    setModals((prev) => ({ ...prev, sharedDrawerOpen: true }))
                  }
                  onOpenRulesModal={() => setModals((prev) => ({ ...prev, lintRulesOpen: true }))}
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

        {hierarchy.activeCollection && modals.swapCharacterOpen ? (
          <Suspense fallback={null}>
            <LazySwapCharacterModal
              open={modals.swapCharacterOpen}
              onOpenChange={(open) => setModals((prev) => ({ ...prev, swapCharacterOpen: open }))}
              collection={hierarchy.activeCollection}
              controls={generation.controls}
              loraChoices={generation.loraChoices}
              onConfirm={async (swapped) => {
                await hierarchy.saveCustomCollection(swapped);
                notify(t("studio.swappedCreated", { name: swapped.title }));
              }}
              onNotify={notify}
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
