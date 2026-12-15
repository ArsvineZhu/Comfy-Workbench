import { Suspense, lazy } from "react";
import type {
  CollectionBundle,
  CollectionSummary,
  ControlField,
  LintRulesDocument,
  PromptBasePreset,
  PromptCollection,
  StoredCollection,
  StoredPreset,
  TagEntry,
  WorkflowSummary,
} from "@comfy-workbench/protocol";

const LazyCollectionSharedDrawer = lazy(() =>
  import("./CollectionSharedDrawer").then((m) => ({ default: m.CollectionSharedDrawer })),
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

export interface StudioModalVisibilityState {
  readonly sharedDrawerOpen: boolean;
  readonly presetsOpen: boolean;
  readonly bundleOpen: boolean;
  readonly lintRulesOpen: boolean;
  readonly swapCharacterOpen: boolean;
}

export interface StudioLazyModalsProps {
  readonly modals: StudioModalVisibilityState;
  readonly onPatchModals: (patch: Partial<StudioModalVisibilityState>) => void;
  readonly collections: readonly CollectionSummary[];
  readonly activeCollection: PromptCollection | null;
  readonly storedPresets: readonly StoredPreset[];
  readonly workflows: readonly WorkflowSummary[];
  readonly controls: readonly ControlField[];
  readonly checkpointChoices: readonly string[];
  readonly loraChoices: readonly string[];
  readonly translations: ReadonlyMap<string, TagEntry>;
  readonly lintRules: LintRulesDocument | null;
  readonly onChangeCollection: (updater: (col: PromptCollection) => PromptCollection) => void;
  readonly onConfirmSwapCharacter: (swapped: PromptCollection) => Promise<void>;
  readonly onSavePreset: (
    preset: PromptBasePreset,
    expectedRevision?: string,
  ) => Promise<StoredPreset>;
  readonly onDeletePreset: (id: string) => Promise<void>;
  readonly onExportBundle: (collectionIds?: readonly string[]) => Promise<CollectionBundle>;
  readonly onImportBundle: (
    bundle: CollectionBundle,
  ) => Promise<{ readonly collections: readonly StoredCollection[] }>;
  readonly onSaveLintRules: (doc: LintRulesDocument) => Promise<LintRulesDocument>;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

export function StudioLazyModals({
  modals,
  onPatchModals,
  collections,
  activeCollection,
  storedPresets,
  workflows,
  controls,
  checkpointChoices,
  loraChoices,
  translations,
  lintRules,
  onChangeCollection,
  onConfirmSwapCharacter,
  onSavePreset,
  onDeletePreset,
  onExportBundle,
  onImportBundle,
  onSaveLintRules,
  onNotify,
}: StudioLazyModalsProps): React.JSX.Element {
  return (
    <>
      {activeCollection && modals.sharedDrawerOpen ? (
        <Suspense fallback={null}>
          <LazyCollectionSharedDrawer
            open={modals.sharedDrawerOpen}
            onOpenChange={(open) => onPatchModals({ sharedDrawerOpen: open })}
            collection={activeCollection}
            presets={storedPresets}
            workflows={workflows}
            controls={controls}
            checkpointChoices={checkpointChoices}
            loraChoices={loraChoices}
            translations={translations}
            onChangeCollection={onChangeCollection}
            onOpenPresets={() => onPatchModals({ presetsOpen: true })}
          />
        </Suspense>
      ) : null}

      {activeCollection && modals.swapCharacterOpen ? (
        <Suspense fallback={null}>
          <LazySwapCharacterModal
            open={modals.swapCharacterOpen}
            onOpenChange={(open) => onPatchModals({ swapCharacterOpen: open })}
            collection={activeCollection}
            controls={controls}
            loraChoices={loraChoices}
            onConfirm={onConfirmSwapCharacter}
            onNotify={onNotify}
          />
        </Suspense>
      ) : null}

      {modals.presetsOpen ? (
        <Suspense fallback={null}>
          <LazyPresetLibraryModal
            open={modals.presetsOpen}
            onOpenChange={(open) => onPatchModals({ presetsOpen: open })}
            presets={storedPresets}
            activePresetId={activeCollection?.basePresetId}
            loraChoices={loraChoices}
            onApplyPresetToCollection={(presetId) =>
              onChangeCollection((col) => ({ ...col, basePresetId: presetId }))
            }
            onSavePreset={onSavePreset}
            onDeletePreset={onDeletePreset}
            onNotify={onNotify}
          />
        </Suspense>
      ) : null}

      {modals.bundleOpen ? (
        <Suspense fallback={null}>
          <LazyBundleImportExportModal
            open={modals.bundleOpen}
            onOpenChange={(open) => onPatchModals({ bundleOpen: open })}
            collections={collections}
            presetsCount={storedPresets.length}
            onExportBundle={onExportBundle}
            onImportBundle={onImportBundle}
            onNotify={onNotify}
          />
        </Suspense>
      ) : null}

      {modals.lintRulesOpen ? (
        <Suspense fallback={null}>
          <LazyLintRulesModal
            open={modals.lintRulesOpen}
            onOpenChange={(open) => onPatchModals({ lintRulesOpen: open })}
            lintRules={lintRules}
            onSaveLintRules={onSaveLintRules}
            onNotify={onNotify}
          />
        </Suspense>
      ) : null}
    </>
  );
}
