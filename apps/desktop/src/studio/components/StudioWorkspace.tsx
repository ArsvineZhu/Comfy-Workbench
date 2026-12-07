import { useCallback, useEffect, useRef, useState } from "react";
import { Boxes, FileText, FolderPlus, Image as ImageIcon, Loader2, RefreshCw, Sparkles } from "lucide-react";
import type { ControlValue } from "@/api/history";
import type { VisionSource } from "@/api/vision";
import { Button } from "@/components/ui/button";
import { SegmentedControl, type SegmentedOption } from "@/components/ui/segmented-control";
import { Sidebar } from "@/components/ui/sidebar";
import "./StudioLayout.css";
import { WorkspaceLoading } from "@/components/WorkspaceLoading";
import { useWorkspaceModule } from "@/hooks/useWorkspaceModule";
import { errorMessage } from "@/lib/utils";
import type { StudioInboundDraft, TagToken } from "@/studio/contracts/document";
import type { SceneToTagsResponse } from "@/studio/contracts/intelligence";
import { createSection, createToken, tokensFromRaw } from "@/studio/document/model";
import { normalizeTokenKey } from "@/studio/document/raw";
import { usePromptIntelligence } from "@/studio/hooks/usePromptIntelligence";
import { useStudioState } from "@/studio/hooks/useStudioState";
import { useWorkflowRunner } from "@/studio/hooks/useWorkflowRunner";
import {
  findCharacterLoraControl,
  findCharacterStrengthControl,
  findStyleLoraControl,
  findWorkflowControl,
} from "@/studio/lib/workflowControls";
import {
  type RestoreRunPayload,
  buildSwappedCharacterCollection,
} from "@/studio/lib/workflowState";
import { BundleModal } from "./BundleModal";
import { CollectionBaseEditor } from "./CollectionBaseEditor";
import { CollectionBatchDialog } from "./CollectionBatchDialog";
import { CollectionRail } from "./CollectionRail";
import { PresetLibraryModal } from "./PresetLibraryModal";
import { PreviewStage } from "./PreviewStage";
import { SceneWorkspace } from "./SceneWorkspace";
import { SwapCharacterModal } from "./SwapCharacterModal";
import { useI18n } from "@/i18n";

const loadNativeGalleryView = () => import("./NativeGalleryView");
const loadNativeModelLibrary = () => import("./NativeModelLibrary");
const loadTagDiscoveryPanel = () => import("./TagDiscoveryPanel");
const loadWorkflowInspector = () => import("./WorkflowInspector");

type StudioSubView = "compose" | "discover" | "gallery" | "models";

interface StudioWorkspaceProps {
  railToggleTick: number;
  activeInstanceUrl?: string;
  inboundDraft: StudioInboundDraft | null;
  onConsumeInboundDraft: () => void;
  onSendToVision: (source: VisionSource) => Promise<boolean>;
  sendingToVision: boolean;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

const QUICK_PARAM_KEYS = ["width", "height", "steps", "cfg", "denoise", "sampler_name", "scheduler"] as const;

export function StudioWorkspace({
  railToggleTick,
  activeInstanceUrl,
  inboundDraft,
  onConsumeInboundDraft,
  onSendToVision,
  sendingToVision,
  onNotify,
}: StudioWorkspaceProps) {
  const { t } = useI18n();
  const subviewOptions: SegmentedOption<StudioSubView>[] = [
    { value: "compose", label: t("studio.compose"), icon: <FileText className="h-3.5 w-3.5" /> },
    { value: "discover", label: t("studio.discover"), icon: <Sparkles className="h-3.5 w-3.5" /> },
    { value: "gallery", label: t("studio.gallery"), icon: <ImageIcon className="h-3.5 w-3.5" /> },
    { value: "models", label: t("studio.modelLibrary"), icon: <Boxes className="h-3.5 w-3.5" /> },
  ];
  const [subView, setSubView] = useState<StudioSubView>("compose");
  const [railOpen, setRailOpen] = useState(() =>
    typeof window === "undefined" ? true : window.innerWidth >= 1024,
  );
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const NativeGalleryView = useWorkspaceModule(loadNativeGalleryView, subView === "gallery")?.NativeGalleryView;
  const NativeModelLibrary = useWorkspaceModule(loadNativeModelLibrary, subView === "models")?.NativeModelLibrary;
  const TagDiscoveryPanel = useWorkspaceModule(loadTagDiscoveryPanel, subView === "discover")?.TagDiscoveryPanel;
  const WorkflowInspector = useWorkspaceModule(loadWorkflowInspector, inspectorOpen)?.WorkflowInspector;
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [bundleOpen, setBundleOpen] = useState(false);
  const [swapModalOpen, setSwapModalOpen] = useState(false);
  const consumedDraftIdRef = useRef("");
  const onConsumeRef = useRef(onConsumeInboundDraft);
  onConsumeRef.current = onConsumeInboundDraft;

  useEffect(() => {
    if (railToggleTick > 0) {
      setRailOpen((v) => !v);
    }
  }, [railToggleTick]);

  const studio = useStudioState(onNotify);

  const runner = useWorkflowRunner({
    activeCollection: studio.activeCollection,
    activeScene: studio.activeScene,
    activeInstanceUrl,
    onUpdateCollection: studio.updateCollection,
    onUpdateSceneById: studio.updateSceneById,
    onNotify,
  });

  const intel = usePromptIntelligence({
    compiled: studio.compiled,
    lintEnabled: studio.activeCollection?.lintEnabled ?? true,
    discoveryOpen: subView === "discover",
    onNotify,
  });

  const handleRestoreRun = useCallback(
    (payload: RestoreRunPayload) => {
      setSubView("compose");
      void studio.restoreRunAsScene(payload, runner.getControlsForWorkflow).catch((err) => {
        onNotify(errorMessage(err), "error");
      });
    },
    [onNotify, runner.getControlsForWorkflow, studio.restoreRunAsScene],
  );

  useEffect(() => {
    if (!inboundDraft || studio.loading || consumedDraftIdRef.current === inboundDraft.id) {
      return;
    }
    consumedDraftIdRef.current = inboundDraft.id;
    setSubView("compose");
    const shouldRestoreRun =
      inboundDraft.source === "history" ||
      Boolean(inboundDraft.overrides) ||
      Boolean(inboundDraft.inputAssets) ||
      inboundDraft.seedUsed !== undefined;
    const task = shouldRestoreRun
      ? studio.restoreRunAsScene(
          {
            title: inboundDraft.title,
            positive: inboundDraft.positive,
            negative: inboundDraft.negative,
            workflowName: inboundDraft.workflowName,
            overrides: inboundDraft.overrides,
            inputAssets: inboundDraft.inputAssets,
            seedUsed: inboundDraft.seedUsed,
            batchSize: inboundDraft.batchSize,
          },
          runner.getControlsForWorkflow,
        )
      : studio.importInboundScene(inboundDraft);
    void task
      .then(() => onConsumeRef.current())
      .catch((err) => onNotify(errorMessage(err), "error"));
  }, [
    inboundDraft,
    onNotify,
    runner.getControlsForWorkflow,
    studio.importInboundScene,
    studio.loading,
    studio.restoreRunAsScene,
  ]);

  const insertTagsIntoActiveScene = (rawTags: string[], targetTitle?: string) => {
    const cleanTags = rawTags.map((t) => t.trim()).filter(Boolean);
    if (cleanTags.length === 0) {
      return;
    }
    studio.updateActiveScene((scene) => {
      const additions = cleanTags.map((raw) => createToken(raw, { kind: "search", provider: "studio" }));
      if (targetTitle) {
        const matchIdx = scene.sections.findIndex((s) => s.title === targetTitle);
        if (matchIdx >= 0) {
          return {
            ...scene,
            sections: scene.sections.map((s, idx) =>
              idx === matchIdx ? { ...s, tokens: [...s.tokens, ...additions] } : s,
            ),
          };
        }
        return { ...scene, sections: [...scene.sections, createSection(targetTitle, additions)] };
      }
      const first = scene.sections[0];
      if (!first) {
        return { ...scene, sections: [createSection(t("studio.baseTags"), additions)] };
      }
      return {
        ...scene,
        sections: [{ ...first, tokens: [...first.tokens, ...additions] }, ...scene.sections.slice(1)],
      };
    });
    onNotify(t("studio.tagsInserted", { count: cleanTags.length }));
  };

  const insertTriggerWordsToCollection = (rawTags: string[]) => {
    const cleanTags = rawTags.map((t) => t.trim()).filter(Boolean);
    if (cleanTags.length === 0 || !studio.activeCollection) {
      return;
    }
    const existingKeys = new Set(
      studio.activeCollection.shared.triggers.map((t) => normalizeTokenKey(t.raw)).filter(Boolean),
    );
    const additions: TagToken[] = [];
    for (const raw of cleanTags) {
      const key = normalizeTokenKey(raw);
      if (key && existingKeys.has(key)) {
        continue;
      }
      if (key) {
        existingKeys.add(key);
      }
      additions.push(createToken(raw, { kind: "model-trigger", modelName: "studio" }));
    }
    if (additions.length === 0) {
      onNotify(t("studio.triggersExist"));
      return;
    }
    studio.updateCollection((cur) => ({
      ...cur,
      shared: {
        ...cur.shared,
        triggers: [...cur.shared.triggers, ...additions],
      },
    }));
    onNotify(t("studio.triggersAdded", { count: additions.length }));
  };

  const applySceneGroups = (res: SceneToTagsResponse) => {
    studio.updateActiveScene((scene) => {
      const nextSections = scene.sections.slice();
      for (const grp of res.groups) {
        const tokens = grp.items.map((item) =>
          createToken(item.canonical.replaceAll("_", " "), { kind: "search", provider: "scene-to-tags" }),
        );
        if (tokens.length === 0) {
          continue;
        }
        const existingIdx = nextSections.findIndex((s) => s.title === grp.groupTitle);
        if (existingIdx >= 0) {
          const cur = nextSections[existingIdx];
          if (cur) {
            nextSections[existingIdx] = { ...cur, tokens: [...cur.tokens, ...tokens] };
          }
        } else {
          nextSections.push(createSection(grp.groupTitle, tokens));
        }
      }
      const negAdditions = res.negative.map((item) =>
        createToken(item.canonical.replaceAll("_", " "), { kind: "search", provider: "scene-to-tags" }),
      );
      return { ...scene, sections: nextSections, negative: [...scene.negative, ...negAdditions] };
    });
    setSubView("compose");
    onNotify(t("studio.groupsApplied"));
  };

  const handleApplyParamsToCollectionDefaults = () => {
    const patch: Record<string, ControlValue> = {};
    for (const name of QUICK_PARAM_KEYS) {
      const ctrl = findWorkflowControl(runner.controls, name);
      if (!ctrl) {
        continue;
      }
      const val = runner.values[ctrl.key];
      if (val !== undefined) {
        patch[ctrl.key] = val;
      }
    }
    if (Object.keys(patch).length === 0) {
      return;
    }
    runner.patchValues(patch, { targetScope: "collection" });
    onNotify(t("studio.samplingDefaultsSaved"));
  };

  const handleRun = () => {
    if (!studio.compiled || studio.loadingCollection) {
      return;
    }
    void runner.runPrompt({
      positive: studio.compiled.positive,
      negative: studio.compiled.negative,
      collectionId: studio.activeCollection?.id ?? null,
      collectionTitle: studio.activeCollection?.title ?? null,
      sceneId: studio.activeScene?.id ?? null,
      sceneTitle: studio.activeScene?.title ?? null,
      title: `${studio.activeCollection?.title ?? "Studio"} · ${studio.activeScene?.title ?? "Run"}`,
    });
  };

  const charLoraCtrl = findCharacterLoraControl(runner.controls);
  const charStrCtrl = findCharacterStrengthControl(runner.controls);
  const currentCharacterLora =
    (charLoraCtrl ? String(runner.values[charLoraCtrl.key] ?? "") : "") ||
    studio.activeCollection?.modelBinding?.characterLora?.name ||
    "";
  const currentCharacterStrengthRaw = charStrCtrl
    ? runner.values[charStrCtrl.key]
    : studio.activeCollection?.modelBinding?.characterLora?.strength;
  const currentCharacterStrength =
    typeof currentCharacterStrengthRaw === "number" && Number.isFinite(currentCharacterStrengthRaw)
      ? currentCharacterStrengthRaw
      : 1;

  if (studio.loading && !studio.activeCollection) {
    return (
      <div className="flex flex-1 min-h-0 items-center justify-center gap-2 text-xs text-[var(--fg-muted)]">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t("studio.loadingWorkspace")}</span>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col lg:flex-row overflow-y-auto lg:overflow-hidden min-h-0">
      <Sidebar
        open={railOpen}
        className="w-full lg:w-[236px] max-h-72 lg:max-h-none border-r-0 lg:border-r border-b lg:border-b-0"
      >
        <CollectionRail
          collections={studio.collections}
          activeCollection={studio.activeCollection}
          collectionSettings={studio.activeCollection ? (
            <CollectionBaseEditor
              key={studio.activeCollection.id}
              collection={studio.activeCollection}
              presets={studio.presetSummaries}
              workflows={runner.workflows}
              getControlsForWorkflow={runner.getControlsForWorkflow}
              translations={intel.translations}
              onChangeCollection={studio.updateCollection}
              onOpenPresets={() => setPresetsOpen(true)}
            />
          ) : null}
          onSelectCollection={(id) => void studio.selectCollection(id)}
          onCreateCollection={() =>
            void studio.createNewCollection(t("studio.newCollection")).catch((e) => onNotify(errorMessage(e), "error"))
          }
          onDuplicateCollection={() =>
            void studio.duplicateCollection().catch((e) => onNotify(errorMessage(e), "error"))
          }
          onOpenSwapCharacter={() => setSwapModalOpen(true)}
          onDeleteCollection={(id) =>
            void studio.removeCollection(id).catch((e) => onNotify(errorMessage(e), "error"))
          }
          onChangeCollection={studio.updateCollection}
          onSelectScene={(sceneId) => studio.updateCollection((cur) => ({ ...cur, activeSceneId: sceneId }))}
          onAddScene={(folderId) => studio.addScene("", folderId)}
          onDuplicateScene={studio.duplicateScene}
          onDeleteScene={studio.deleteScene}
          onOpenPresets={() => setPresetsOpen(true)}
          onOpenBundle={() => setBundleOpen(true)}
        />
      </Sidebar>

      <div className="flex flex-1 flex-col min-w-0 min-h-[480px] lg:min-h-0">
        <div className="studio-navigation-row flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-app)] px-4 py-1 shrink-0 overflow-x-auto">
          <SegmentedControl
            size="sm"
            value={subView}
            onValueChange={setSubView}
            options={subviewOptions}
            aria-label={t("studio.subViews")}
          />
          <div className="flex min-w-0 items-center gap-2">
            {studio.activeCollection ? (
              <span className="hidden truncate text-xs font-medium text-[var(--fg-muted)] sm:inline">
                {studio.activeCollection.title}
              </span>
            ) : null}
            <CollectionBatchDialog
              collection={studio.activeCollection}
              preset={studio.activePreset}
              instanceUrl={activeInstanceUrl}
              ready={!studio.loadingCollection && !studio.loadingPreset}
              workflows={runner.workflows}
              getControls={runner.getControlsForWorkflow}
              onNotify={onNotify}
            />
          </div>
        </div>

        <div key={subView} className="motion-view flex-1 min-h-0 overflow-hidden">
          {subView === "compose" ? (
            studio.activeCollection && studio.activeScene && studio.compiled && !studio.loadingCollection ? (
              <SceneWorkspace
                collection={studio.activeCollection}
                scene={studio.activeScene}
                compiled={studio.compiled}
                translations={intel.translations}
                diagnostics={intel.diagnostics}
                lintRules={intel.lintRules}
                canUndo={studio.canUndo}
                canRedo={studio.canRedo}
                onUndo={studio.undo}
                onRedo={studio.redo}
                onChangeCollection={studio.updateCollection}
                onUpdateScene={studio.updateActiveScene}
                onWhitelistTag={intel.whitelistTag}
                onSaveLintRules={intel.saveLintRules}
                onNotify={onNotify}
              />
            ) : studio.loading || studio.loadingPreset || studio.loadingCollection ? (
              <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--fg-muted)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>{t("studio.loadingWorkspace")}</span>
              </div>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
                <div className="text-xs font-medium text-[var(--fg-secondary)]">{t("studio.workspaceLoadFailed")}</div>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="primary" onClick={() => void studio.reload()}>
                    <RefreshCw className="h-3.5 w-3.5" />
                    {t("studio.retry")}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      void studio.createNewCollection(t("studio.newCollection")).catch((e) => onNotify(errorMessage(e), "error"))
                    }
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    {t("studio.newCollection")}
                  </Button>
                </div>
              </div>
            )
          ) : null}

          {subView === "discover" && TagDiscoveryPanel ? (
            <TagDiscoveryPanel
              llmSettings={intel.llmSettings}
              onSaveLlmSettings={intel.saveLlmSettings}
              onTestLlm={intel.testLlmConnection}
              onSceneToTags={intel.sceneToTags}
              onInsertTags={insertTagsIntoActiveScene}
              onApplySceneGroups={applySceneGroups}
              onNotify={onNotify}
            />
          ) : null}

          {subView === "gallery" && NativeGalleryView ? (
            <NativeGalleryView
              activeInstanceUrl={activeInstanceUrl}
              onSendToVision={onSendToVision}
              sendingToVision={sendingToVision}
              onSendPromptToScene={(pos, neg) => {
                studio.updateActiveScene((scene) => ({
                  ...scene,
                  sections: [
                    ...scene.sections,
                    createSection(t("studio.galleryExtracted"), tokensFromRaw(pos, { kind: "import", source: "gallery" })),
                  ],
                  negative: [...scene.negative, ...tokensFromRaw(neg, { kind: "import", source: "gallery" })],
                }));
                setSubView("compose");
                onNotify(t("studio.imagePromptAppended"));
              }}
              onRestoreRunParams={handleRestoreRun}
              onUseAsWorkflowInput={(val, sha256) => {
                const imgField =
                  runner.controls.find(
                    (c) =>
                      c.kind === "image" &&
                      !runner.inputAssets[c.key] &&
                      !String(runner.values[c.key] ?? "").trim(),
                  ) ?? runner.controls.find((c) => c.kind === "image");
                if (imgField) {
                  runner.patchImageInput(imgField.key, val, sha256);
                  onNotify(t("studio.fieldFilled", { field: imgField.label }));
                } else {
                  runner.setBindingValue("reference", val, {
                    targetScope: "scene",
                    inputAssetPatch: sha256 ? { reference: sha256 } : undefined,
                  });
                }
              }}
              onNotify={onNotify}
            />
          ) : null}

          {subView === "models" && NativeModelLibrary ? (
            <NativeModelLibrary
              activeInstanceUrl={activeInstanceUrl}
              onInsertTags={insertTriggerWordsToCollection}
              onBindModelToWorkflow={(target, relPath) => {
                if (target === "checkpoint") {
                  runner.setBindingValue("checkpoint", relPath, { targetScope: "collection" });
                  return;
                }
                if (target === "characterLora") {
                  const ctrl = findCharacterLoraControl(runner.controls);
                  runner.patchValues({ [ctrl ? ctrl.key : "characterLora"]: relPath }, { targetScope: "collection" });
                  return;
                }
                const ctrl = findStyleLoraControl(runner.controls);
                runner.patchValues({ [ctrl ? ctrl.key : "styleLora"]: relPath }, { targetScope: "collection" });
              }}
              onNotify={onNotify}
            />
          ) : null}
          {((subView === "discover" && !TagDiscoveryPanel) || (subView === "gallery" && !NativeGalleryView) ||
            (subView === "models" && !NativeModelLibrary)) ? <WorkspaceLoading /> : null}
        </div>
      </div>

      <div className="w-full lg:w-[370px] xl:w-[430px] shrink-0 min-h-[380px] lg:min-h-0 border-t lg:border-t-0">
        <PreviewStage
          onSendToVision={onSendToVision}
          sendingToVision={sendingToVision}
          selectedWorkflow={runner.selectedWorkflow}
          controls={runner.controls}
          values={runner.values}
          inputAssets={runner.inputAssets}
          activeInstanceUrl={activeInstanceUrl}
          onPatchImage={runner.patchImageInput}
          batchSize={runner.batchSize}
          onChangeBatchSize={runner.setBatchSize}
          inspectorOpen={inspectorOpen}
          onToggleInspector={() => setInspectorOpen((v) => !v)}
          submitting={runner.submitting}
          running={runner.running}
          receiving={runner.receiving}
          sseConnected={runner.sseConnected}
          progress={runner.progress}
          livePreviewUrl={runner.livePreviewUrl}
          completedImages={runner.completedImages}
          task={runner.task}
          onRun={handleRun}
          onInterrupt={() => void runner.interrupt()}
          onResume={() => void runner.resume()}
          compiledPositive={studio.compiled?.positive}
          lastRunTrace={runner.lastRunTrace}
          onPinSeed={(seed) => {
            runner.setRandomSeed(false);
            runner.setBindingValue("seed", seed, { targetScope: "scene" });
          }}
          onRestoreRun={(params) =>
            handleRestoreRun({
              title: runner.lastRunTrace?.title || params.sceneTitle || t("studio.runRecord"),
              positive: runner.lastRunTrace?.positive ?? studio.compiled?.positive ?? "",
              negative: runner.lastRunTrace?.negative ?? studio.compiled?.negative ?? "",
              workflowName: params.workflowName || null,
              overrides: params.overrides,
              inputAssets: params.inputAssets,
              seedUsed: typeof params.seedUsed === "number" ? params.seedUsed : undefined,
              batchSize: params.batchSize,
            })
          }
          onNotify={onNotify}
        />
      </div>

      <Sidebar open={inspectorOpen} desktopWidth={290} className="w-full lg:w-[290px] max-h-[min(50vh,480px)] lg:max-h-none border-r-0 border-t lg:border-t-0">
        <div className="h-full min-h-[300px] lg:min-h-0">
          {WorkflowInspector ? <WorkflowInspector
            controls={runner.controls}
            values={runner.values}
            provenanceByKey={runner.provenanceByKey}
            inputAssets={runner.inputAssets}
            activeInstanceUrl={activeInstanceUrl}
            onPatchValues={runner.patchValues}
            onPatchImage={runner.patchImageInput}
            randomSeed={runner.randomSeed}
            onChangeRandomSeed={runner.setRandomSeed}
            onApplyParamsToCollectionDefaults={handleApplyParamsToCollectionDefaults}
            onResetOverride={runner.resetControl}
            onPromoteToCollection={(key) => {
              runner.promoteControlToCollection(key);
              onNotify(t("studio.sharedParamSaved"));
            }}
            onNotify={onNotify}
          /> : inspectorOpen ? <WorkspaceLoading /> : null}
        </div>
      </Sidebar>

      {presetsOpen ? (
        <PresetLibraryModal
          open={presetsOpen}
          onOpenChange={setPresetsOpen}
          presets={studio.presetSummaries}
          activePresetId={studio.activeCollection?.basePresetId ?? null}
          onSelectPresetForCollection={(id) => studio.updateCollection((cur) => ({ ...cur, basePresetId: id }))}
          onSavePreset={studio.savePresetItem}
          onDeletePreset={studio.removePreset}
          onNotify={onNotify}
        />
      ) : null}

      <BundleModal
        open={bundleOpen}
        onOpenChange={setBundleOpen}
        collections={studio.collections}
        presets={studio.presetSummaries}
        onExportBundle={studio.exportBundle}
        onImportBundle={studio.importBundle}
        onNotify={onNotify}
      />

      {studio.activeCollection ? (
        <SwapCharacterModal
          open={swapModalOpen}
          onOpenChange={setSwapModalOpen}
          collection={studio.activeCollection}
          controls={runner.controls}
          currentCharacterLora={currentCharacterLora}
          currentCharacterStrength={currentCharacterStrength}
          activeInstanceUrl={activeInstanceUrl}
          onConfirm={async (opts) => {
            if (!studio.activeCollection) {
              return;
            }
            const swapped = buildSwappedCharacterCollection(studio.activeCollection, runner.controls, opts);
            await studio.createCustomCollection(swapped);
            onNotify(t("studio.swappedCreated", { name: swapped.title }));
          }}
          onNotify={onNotify}
        />
      ) : null}
    </div>
  );
}
