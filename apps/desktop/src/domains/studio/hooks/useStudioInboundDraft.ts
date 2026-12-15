import { useCallback, useEffect, useMemo, useRef } from "react";
import type {
  CollectionSummary,
  ControlField,
  PromptCollection,
  RunView,
  StoredPreset,
} from "@comfy-workbench/protocol";
import type { StudioInboundDraft } from "../../../infra/navigation";
import { buildSceneFromInboundDraft } from "../model/studioDocument";
import { useStudioText } from "../model/studioText";

export interface StudioInboundDraftHierarchy {
  readonly loading: boolean;
  readonly collections: readonly CollectionSummary[];
  readonly activeCollection: PromptCollection | null;
  readonly storedPresets: readonly StoredPreset[];
  readonly selectCollection: (id: string) => Promise<void>;
  readonly updateCollection: (updater: (col: PromptCollection) => PromptCollection) => void;
}

export interface StudioInboundDraftGeneration {
  readonly effectiveWorkflowName: string;
  readonly controls: readonly ControlField[];
  readonly fetchControlsForWorkflow: (name: string) => Promise<readonly ControlField[]>;
  readonly setSelectedWorkflowOverride: (name: string) => void;
  readonly setBatchCount: (count: number) => void;
  readonly setRandomSeed: (next: boolean) => void;
  readonly setPinnedSeed: (seed: number | null) => void;
}

export function useStudioInboundDraft(options: {
  readonly inboundDraft: StudioInboundDraft | null;
  readonly consumeInboundDraft: () => void;
  readonly hierarchy: StudioInboundDraftHierarchy;
  readonly generation: StudioInboundDraftGeneration;
  readonly onSwitchToCompose: () => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}) {
  const { inboundDraft, consumeInboundDraft, hierarchy, generation, onSwitchToCompose, onNotify } =
    options;
  const { t } = useStudioText();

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
        onSwitchToCompose();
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
      onSwitchToCompose();
      onNotify(draft.source === "history" ? t("studio.restoredScene") : t("studio.importedPrompt"));
    },
    [generation, hierarchy, inboundLabels, onNotify, onSwitchToCompose, t],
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

  return { handleRestoreRunFromStage };
}
