import { Camera, ClipboardPaste, Cpu, Images, RefreshCw, ScanEye } from "lucide-react";
import { AppearanceProvider } from "../../infra/appearance";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  HubPageHeader,
  ScreenCropModal,
  SegmentedControl,
  isProposalIntercept,
} from "../../ui";
import "../../styles/domains/vision.css";
import { VisionExportToLoraDialog } from "./VisionExportToLoraDialog";
import { VisionGalleryRail } from "./VisionGalleryRail";
import { VisionInspectorPanel } from "./VisionInspectorPanel";
import { VisionSubjectCanvas } from "./VisionSubjectCanvas";
import { VisionTagsAndPalettePanel } from "./VisionTagsAndPalettePanel";
import { WatermarkRegionEditor } from "./WatermarkRegionEditor";
import { useVisionWorkspace } from "./useVisionWorkspace";
import type { VisionResultTab } from "./visionTypes";

export interface VisionWorkspaceViewProps {
  readonly initialAssetSha?: string | null;
}

export function VisionWorkspaceView({ initialAssetSha = null }: VisionWorkspaceViewProps) {
  const vm = useVisionWorkspace(initialAssetSha);
  const { t, notify, dialogs, patchDialogs, workspaceState, patchWorkspace, activeSummary } = vm;

  const content = (
    <div
      className={`vision-workspace ${workspaceState.dragActive ? "vision-workspace--drag" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        if (!workspaceState.dragActive) {
          patchWorkspace({ dragActive: true });
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) {
          patchWorkspace({ dragActive: false });
        }
      }}
      onDrop={vm.handleDrop}
    >
      <HubPageHeader
        icon={ScanEye}
        title={t("vision.title")}
        tip={t("vision.tip")}
        badge={<Badge variant="outline">{vm.items.length}</Badge>}
      >
        <Button size="sm" variant="secondary" onClick={() => patchDialogs({ galleryOpen: true })}>
          <Images className="h-3.5 w-3.5" />
          <span>{t("vision.pickGallery")}</span>
        </Button>
        <Button size="sm" variant="outline" onClick={() => void vm.handlePasteButton()}>
          <ClipboardPaste className="h-3.5 w-3.5" />
          <span>{t("vision.clipboard")}</span>
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={vm.screenshotMut.isPending}
          onClick={() => void vm.handleCaptureScreen()}
        >
          <Camera className="h-3.5 w-3.5" />
          <span>{t("vision.captureScreen")}</span>
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" disabled={vm.unloadMut.isPending}>
              <Cpu className="h-3.5 w-3.5" />
              <span>{t("vision.unloadBtn")}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => void vm.handleUnload("all")}>
              {t("vision.unloadAll")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void vm.handleUnload("pixai")}>
              {t("vision.unloadPixai")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void vm.handleUnload("u2net")}>
              {t("vision.unloadU2net")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void vm.handleUnload("watermark")}>
              {t("vision.unloadWatermark")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void vm.listQuery.refetch();
            if (vm.activeSha) {
              void vm.detailQuery.refetch();
              void vm.tagsQuery.refetch();
            }
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span>{t("common.refresh")}</span>
        </Button>
      </HubPageHeader>

      <div className="vision-body">
        <VisionGalleryRail
          items={vm.items}
          selectedSha={vm.activeSha}
          tagFilter={vm.filters.tag}
          originFilter={vm.filters.origin}
          policyMode={vm.policyMode}
          revealedShas={vm.revealedSet}
          galleryPickerOpen={dialogs.galleryOpen}
          importDialogOpen={dialogs.importOpen}
          busy={vm.busy}
          onGalleryPickerOpenChange={(galleryOpen) => patchDialogs({ galleryOpen })}
          onImportDialogOpenChange={(importOpen) => patchDialogs({ importOpen })}
          onSelectSha={vm.setSelectedSha}
          onTagFilterChange={(tag) => vm.setFilters((prev) => ({ ...prev, tag }))}
          onOriginFilterChange={(origin) => vm.setFilters((prev) => ({ ...prev, origin }))}
          onUploadFiles={vm.handleUploadFiles}
          onImportPaths={(paths, originKind) =>
            vm.guarded(async () => {
              const out = await vm.importMut.mutateAsync({ paths, originKind });
              if (out.items[0]) vm.setSelectedSha(out.items[0].summary.sha256);
              notify(t("vision.toast.batchImported", { count: out.items.length }));
            })
          }
          onDeleteAsset={(sha256, deleteBlob) =>
            vm.guarded(async () => {
              await vm.deleteMut.mutateAsync({ sha256, deleteBlob });
              vm.setSelectedSha((prev) => (prev === sha256 ? null : prev));
              notify(t("vision.toast.deleted"));
            })
          }
          onPurgeOrphans={() =>
            vm.guarded(async () => {
              await vm.purgeMut.mutateAsync({});
              notify(t("vision.batchPurge"));
            })
          }
          onBatchTags={(sha256s, add, remove) =>
            vm.guarded(async () => {
              await vm.tagsBatchMut.mutateAsync({ sha256s, add, remove });
              notify(t("vision.toast.analyzeDone"));
            })
          }
          onBatchNsfwScan={(sha256s, usePixai) =>
            vm.guarded(async () => {
              await vm.nsfwScanMut.mutateAsync({
                sha256s,
                preferGpu: vm.analysisOpts.preferGpu,
                usePixai,
              });
              notify(t("vision.batchScanNsfw"));
            })
          }
        />

        <section className="vision-main-col">
          {!vm.activeSha || !activeSummary ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--border-hairline)] p-10 text-center">
              <ScanEye className="h-8 w-8 text-[var(--fg-muted)]" />
              <h3 className="text-sm font-semibold">{t("vision.emptyTitle")}</h3>
              <p className="max-w-md text-xs text-[var(--fg-muted)]">{t("vision.tip")}</p>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => patchDialogs({ galleryOpen: true })}
                >
                  <Images className="h-3.5 w-3.5" />
                  <span>{t("vision.pickGallery")}</span>
                </Button>
                <Button size="sm" variant="outline" onClick={() => void vm.handlePasteButton()}>
                  <ClipboardPaste className="h-3.5 w-3.5" />
                  <span>{t("vision.emptyClipboard")}</span>
                </Button>
              </div>
            </div>
          ) : (
            <>
              <VisionSubjectCanvas
                key={`canvas-${activeSummary.sha256}`}
                summary={activeSummary}
                mode={workspaceState.canvasMode}
                hasMask={Boolean(vm.detail?.hasMask)}
                maskThreshold={vm.analysisOpts.maskThreshold}
                occluded={vm.isOccluded}
                policyMode={vm.policyMode}
                revealed={vm.revealedSet.has(activeSummary.sha256)}
                watermarkRegions={vm.wmRegions}
                watermarkCandidates={vm.visibleWmCandidates}
                watermarkDirty={vm.wmDirty}
                watermarkCanUndo={vm.activeWmDraft.history.length > 0}
                watermarkSaving={vm.wmUpdateMut.isPending}
                lastProvider={vm.analysisOpts.lastProvider}
                onModeChange={(canvasMode) => patchWorkspace({ canvasMode })}
                onToggleReveal={vm.toggleRevealCurrent}
                onQuickMarkSafe={() => void vm.setSafetyOverride("safe")}
                onCommitWatermarks={vm.commitWmRegions}
                onUndoWatermarks={vm.undoWmRegions}
                onDiscardWatermarks={vm.discardWmRegions}
                onSaveWatermarks={vm.saveWmRegions}
              />

              <div className="vision-results-tabs">
                <SegmentedControl<VisionResultTab>
                  size="sm"
                  value={workspaceState.activeResultTab}
                  onValueChange={(activeResultTab) => patchWorkspace({ activeResultTab })}
                  aria-label={t("vision.title")}
                  options={[
                    { value: "tags", label: `${t("vision.tab.tags")} (${vm.tagsCount})` },
                    { value: "colors", label: t("vision.tab.colors") },
                    {
                      value: "watermarks",
                      label: `${t("vision.tab.watermarks")} (${vm.wmRegions.length})`,
                    },
                  ]}
                />
              </div>

              {workspaceState.activeResultTab === "watermarks" ? (
                <WatermarkRegionEditor
                  regions={vm.wmRegions}
                  visibleCandidates={vm.visibleWmCandidates}
                  totalCandidates={vm.candidateWatermarks.length}
                  dirty={vm.wmDirty}
                  canUndo={vm.activeWmDraft.history.length > 0}
                  occluded={vm.isOccluded}
                  detecting={vm.wmDetectMut.isPending}
                  saving={vm.wmUpdateMut.isPending}
                  onDetect={() =>
                    vm.guarded(async () => {
                      const out = await vm.wmDetectMut.mutateAsync({
                        sha256: activeSummary.sha256,
                        preferGpu: vm.analysisOpts.preferGpu,
                      });
                      patchWorkspace({
                        wmDraft: { ...vm.activeWmDraft, sha: vm.draftSha, dismissed: false },
                      });
                      notify(
                        out.candidates.length > 0
                          ? t("vision.watermark.suggestions", { count: out.candidates.length })
                          : t("vision.watermark.none"),
                      );
                    })
                  }
                  onMarkOnCanvas={() => patchWorkspace({ canvasMode: "watermarks" })}
                  onCommit={vm.commitWmRegions}
                  onUndo={vm.undoWmRegions}
                  onDiscard={vm.discardWmRegions}
                  onDismissCandidates={() =>
                    patchWorkspace({
                      wmDraft: { ...vm.activeWmDraft, sha: vm.draftSha, dismissed: true },
                    })
                  }
                  onSave={vm.saveWmRegions}
                />
              ) : (
                <VisionTagsAndPalettePanel
                  section={workspaceState.activeResultTab}
                  autoTags={vm.autoTagsList}
                  userTags={vm.tagsQuery.data?.userTags ?? vm.detail?.userTags ?? []}
                  effectiveTags={vm.effectiveTagsList}
                  palettes={vm.detail?.palettes ?? []}
                  characterColors={vm.detail?.characterColors ?? []}
                  hasMask={Boolean(vm.detail?.hasMask)}
                  maskThreshold={vm.analysisOpts.maskThreshold}
                  tagThreshold={vm.analysisOpts.tagThreshold}
                  hideMeta={vm.analysisOpts.hideMeta}
                  colorCount={vm.analysisOpts.colorCount}
                  useSubjectMask={vm.analysisOpts.useSubjectMask}
                  redactNsfwTags={vm.policyMode !== "show"}
                  busy={vm.busy}
                  onAnalyzeNow={vm.handleAnalyze}
                  onSendToStudio={vm.handleSendToStudio}
                  onRecomputePalette={(threshold, count, useSubjectMask) =>
                    vm.guarded(async () => {
                      await vm.paletteMut.mutateAsync({
                        sha256: activeSummary.sha256,
                        maskThreshold: threshold,
                        colorCount: count,
                        useSubjectMask,
                      });
                      notify(t("vision.toast.paletteUpdated"));
                    })
                  }
                  onExtractCharacterColors={() =>
                    vm.guarded(async () => {
                      await vm.charColorMut.mutateAsync({ sha256: activeSummary.sha256 });
                      notify(t("vision.results.characterColorsTitle"));
                    })
                  }
                  onUpdateTags={(add, remove, clear) =>
                    vm.guarded(async () => {
                      const res = await vm.tagsUpdateMut.mutateAsync({
                        sha256: activeSummary.sha256,
                        ...(add.length > 0 ? { add } : {}),
                        ...(remove.length > 0 ? { remove } : {}),
                        ...(clear.length > 0 ? { clear } : {}),
                      });
                      if (isProposalIntercept(res)) notify(`#${res.proposal?.number ?? ""}`);
                    })
                  }
                  onCopyText={vm.handleCopyText}
                />
              )}
            </>
          )}
        </section>

        <VisionInspectorPanel
          activeSummary={activeSummary}
          hasMask={Boolean(vm.detail?.hasMask)}
          analysisOpts={vm.analysisOpts}
          pendingSpecs={vm.pendingSpecs}
          specsLoading={vm.visionSpecsQuery.isPending}
          downloadingModels={workspaceState.downloadingModels}
          downloadingPending={vm.downloadModelMut.isPending}
          analyzing={vm.analyzeMut.isPending}
          deleting={vm.deleteMut.isPending}
          busy={vm.busy}
          onChangeOpts={(patch) => vm.setAnalysisOverrides((prev) => ({ ...prev, ...patch }))}
          onAnalyze={vm.handleAnalyze}
          onDownloadModel={(key) =>
            vm.guarded(async () => {
              const job = await vm.downloadModelMut.mutateAsync({ id: key });
              if (job) {
                patchWorkspace({
                  downloadingModels: { ...workspaceState.downloadingModels, [key]: job },
                });
              }
            })
          }
          onScanSafety={(usePixai) =>
            vm.guarded(async () => {
              if (!activeSummary) return;
              await vm.nsfwScanMut.mutateAsync({
                sha256s: [activeSummary.sha256],
                preferGpu: vm.analysisOpts.preferGpu,
                usePixai,
              });
            })
          }
          onSetOverride={vm.setSafetyOverride}
          onClearOverride={() =>
            vm.guarded(async () => {
              if (!activeSummary) return;
              await vm.nsfwOverrideMut.mutateAsync({ sha256: activeSummary.sha256 });
              notify(t("vision.nsfwOverrideCleared"));
            })
          }
          onOpenLoraDialog={() => patchDialogs({ loraOpen: true })}
          onDeleteAsset={() =>
            vm.guarded(async () => {
              if (!activeSummary) return;
              await vm.deleteMut.mutateAsync({ sha256: activeSummary.sha256, deleteBlob: false });
              vm.setSelectedSha(null);
              notify(t("vision.toast.deleted"));
            })
          }
        />
      </div>

      <ScreenCropModal
        open={dialogs.cropSrc !== null}
        imageDataUrl={dialogs.cropSrc}
        onCancel={() => patchDialogs({ cropSrc: null })}
        onConfirm={(croppedDataUrl) => {
          patchDialogs({ cropSrc: null });
          const commaIdx = croppedDataUrl.indexOf(",");
          const dataB64 = commaIdx >= 0 ? croppedDataUrl.slice(commaIdx + 1) : croppedDataUrl;
          void vm.guarded(async () => {
            const created = await vm.uploadMut.mutateAsync({
              sourceName: "screenshot.png",
              dataB64,
              originKind: "vision",
            });
            vm.setSelectedSha(created.summary.sha256);
            notify(t("vision.toast.imported"));
          });
        }}
      />

      <VisionExportToLoraDialog
        open={dialogs.loraOpen}
        activeSha={vm.activeSha}
        projects={vm.loraProjects}
        selectedProject={dialogs.loraProject}
        groupFolder={dialogs.loraGroup}
        pending={vm.addToLoraMut.isPending}
        onOpenChange={(loraOpen) => patchDialogs({ loraOpen })}
        onProjectChange={(loraProject) => patchDialogs({ loraProject })}
        onGroupChange={(loraGroup) => patchDialogs({ loraGroup })}
        onConfirm={() => {
          if (!vm.activeSha || !dialogs.loraProject) return;
          void vm.guarded(async () => {
            await vm.addToLoraMut.mutateAsync({
              projectName: dialogs.loraProject,
              items: [
                {
                  sha256: vm.activeSha!,
                  groupFolder: dialogs.loraGroup.trim() || "default",
                  excluded: false,
                },
              ],
            });
            notify(t("vision.toast.addedToLora", { project: dialogs.loraProject }));
            patchDialogs({ loraOpen: false });
          });
        }}
      />
    </div>
  );

  return vm.syncedAppearance ? (
    <AppearanceProvider value={vm.syncedAppearance}>{content}</AppearanceProvider>
  ) : (
    content
  );
}
