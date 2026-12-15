import { useState } from "react";
import { History, Layers, Loader2 } from "lucide-react";
import type {
  ControlField,
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  WorkflowSummary,
} from "@comfy-workbench/protocol";
import type { WorkspaceTab } from "../../../infra/navigation";
import { useOpMutation } from "../../../infra/query";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../../ui";
import { formatWorkbenchErrorMessage, useStudioText } from "../model/studioText";
import {
  formatControlLabel,
  resolveEffectiveInputAssets,
  resolveMergedOverridesForSubmit,
} from "../model/workflowBindings";

export interface CollectionBatchDialogProps {
  readonly collection: PromptCollection | null;
  readonly scene: PromptScene | null;
  readonly preset: PromptBasePreset | null;
  readonly workflows: readonly WorkflowSummary[];
  readonly workflowName: string;
  readonly controls: readonly ControlField[];
  readonly onNavigateTab?: (tab: WorkspaceTab) => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

function parseSeedList(raw: string): number[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n))
    .map((n) => Math.trunc(n));
}

function parseSweepValues(raw: string, numeric: boolean): unknown[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      if (!numeric) return s;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    })
    .filter((v): v is string | number => v !== null);
}

interface BatchSweepFormState {
  readonly mode: "collection" | "single";
  readonly selectedSceneIds: ReadonlySet<string>;
  readonly seedCount: number;
  readonly explicitSeedsRaw: string;
  readonly sweepControlKey: string;
  readonly sweepValuesRaw: string;
}

export function CollectionBatchDialog({
  collection,
  scene,
  preset,
  workflows,
  workflowName,
  controls,
  onNavigateTab,
  onNotify,
}: CollectionBatchDialogProps): React.JSX.Element {
  const { t } = useStudioText();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<BatchSweepFormState>(() => ({
    mode: "collection",
    selectedSceneIds: new Set<string>(),
    seedCount: 1,
    explicitSeedsRaw: "",
    sweepControlKey: "__none__",
    sweepValuesRaw: "",
  }));

  const submitBatchMut = useOpMutation("runs.submitBatch", {
    invalidateDomains: ["runs", "jobs"],
  });
  const submitting = submitBatchMut.isPending;

  const { mode, selectedSceneIds, seedCount, explicitSeedsRaw, sweepControlKey, sweepValuesRaw } =
    form;

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen && collection) {
      setForm((prev) => ({
        ...prev,
        selectedSceneIds: new Set(collection.scenes.map((s) => s.id)),
      }));
    }
    setOpen(nextOpen);
  };

  const sweepableControls = controls.filter(
    (c) => c.kind === "int" || c.kind === "float" || c.kind === "enum",
  );

  const handleSubmitBatch = async () => {
    const wf = workflowName || workflows[0]?.name || "";
    if (!wf) {
      onNotify(t("studio.workflowNotSelected"), "error");
      return;
    }
    try {
      const explicitSeeds = parseSeedList(explicitSeedsRaw);
      let controlSweeps: Record<string, readonly unknown[]> | undefined;
      if (sweepControlKey !== "__none__" && sweepValuesRaw.trim()) {
        const ctrl = controls.find((c) => c.key === sweepControlKey);
        const isNum = ctrl?.kind === "int" || ctrl?.kind === "float";
        const parsed = parseSweepValues(sweepValuesRaw, Boolean(isNum));
        if (parsed.length > 0) controlSweeps = { [sweepControlKey]: parsed };
      }
      if (mode === "collection" && collection) {
        await submitBatchMut.mutateAsync({
          kind: "collection",
          title: collection.title,
          collectionId: collection.id,
          sceneIds: [...selectedSceneIds],
          workflowName: wf,
          collection,
          ...(preset ? { preset } : {}),
          ...(explicitSeeds.length > 0 ? { seeds: explicitSeeds } : { count: seedCount }),
          ...(controlSweeps ? { controlSweeps } : {}),
        });
      } else {
        await submitBatchMut.mutateAsync({
          kind: "single",
          title: scene ? `${collection?.title ?? t("space.studio")} / ${scene.title}` : wf,
          ...(collection ? { collectionId: collection.id, collection } : {}),
          ...(scene ? { sceneId: scene.id, scene } : {}),
          ...(preset ? { preset } : {}),
          workflowName: wf,
          overrides: resolveMergedOverridesForSubmit(collection, scene),
          inputAssets: resolveEffectiveInputAssets(collection, scene, controls),
          ...(explicitSeeds.length > 0 ? { seeds: explicitSeeds } : { count: seedCount }),
          ...(controlSweeps ? { controlSweeps } : {}),
        });
      }
      onNotify(t("studio.batchEnqueued"));
      setOpen(false);
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

  const itemCount =
    mode === "collection" ? selectedSceneIds.size * Math.max(1, seedCount) : Math.max(1, seedCount);

  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => handleOpenChange(true)}>
        <Layers className="h-3.5 w-3.5" />
        <span>{t("studio.batchGenerate")}</span>
      </Button>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("studio.batchGenerate")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <SegmentedControl
              size="sm"
              value={mode}
              onValueChange={(nextMode) => setForm((prev) => ({ ...prev, mode: nextMode }))}
              options={[
                { value: "collection", label: t("studio.batchModeCollection") },
                { value: "single", label: t("studio.batchModeSweep") },
              ]}
            />
            {mode === "collection" && collection ? (
              <div className="studio-batch-scenes">
                <div className="studio-batch-scenes__head">
                  <span className="text-xs font-medium">
                    {t("studio.batchSceneSelection")} ({selectedSceneIds.size}/
                    {collection.scenes.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const allSelected = selectedSceneIds.size === collection.scenes.length;
                      setForm((prev) => ({
                        ...prev,
                        selectedSceneIds: new Set(
                          allSelected ? [] : collection.scenes.map((s) => s.id),
                        ),
                      }));
                    }}
                    className="studio-link-btn"
                  >
                    {selectedSceneIds.size === collection.scenes.length
                      ? t("studio.batchClearSelection")
                      : t("studio.batchSelectAll")}
                  </button>
                </div>
                <div className="studio-batch-scenes__list">
                  {collection.scenes.map((sc) => (
                    <label key={sc.id} className="studio-batch-scenes__item">
                      <input
                        type="checkbox"
                        checked={selectedSceneIds.has(sc.id)}
                        onChange={(e) => {
                          const checked = e.currentTarget.checked;
                          setForm((prev) => {
                            const next = new Set(prev.selectedSceneIds);
                            if (checked) next.add(sc.id);
                            else next.delete(sc.id);
                            return { ...prev, selectedSceneIds: next };
                          });
                        }}
                      />
                      <span className="truncate">{sc.title}</span>
                    </label>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="studio-batch-sweep-fields">
              <div className="studio-form-field">
                <span>{t("studio.batchSeedsPerItem")}</span>
                <Input
                  type="number"
                  min={1}
                  max={32}
                  value={String(seedCount)}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      seedCount: Math.max(1, Math.min(32, Number(e.target.value) || 1)),
                    }))
                  }
                  aria-label={t("studio.batchSeedsPerItem")}
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="studio-form-field">
                <span>{t("studio.batchExplicitSeeds")}</span>
                <Input
                  value={explicitSeedsRaw}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, explicitSeedsRaw: e.target.value }))
                  }
                  placeholder={t("studio.batchExplicitSeedsPlaceholder")}
                  aria-label={t("studio.batchExplicitSeeds")}
                  className="h-8 font-mono text-xs"
                />
              </div>
            </div>
            {sweepableControls.length > 0 ? (
              <div className="studio-batch-sweep-fields">
                <div className="studio-form-field">
                  <span>{t("studio.batchParamSweep")}</span>
                  <Select
                    value={sweepControlKey}
                    onValueChange={(nextKey) =>
                      setForm((prev) => ({ ...prev, sweepControlKey: nextKey }))
                    }
                  >
                    <SelectTrigger aria-label={t("studio.batchParamSweep")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">{t("studio.batchNoSweep")}</SelectItem>
                      {sweepableControls.map((c) => (
                        <SelectItem key={c.key} value={c.key}>
                          {formatControlLabel(c)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {sweepControlKey !== "__none__" ? (
                  <div className="studio-form-field">
                    <span>{t("studio.batchSweepValues")}</span>
                    <Input
                      value={sweepValuesRaw}
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, sweepValuesRaw: e.target.value }))
                      }
                      placeholder={t("studio.batchSweepValuesPlaceholder")}
                      aria-label={t("studio.batchSweepValues")}
                      className="h-8 font-mono text-xs"
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
          <DialogFooter>
            {onNavigateTab ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setOpen(false);
                  onNavigateTab("runs");
                }}
              >
                <History className="h-3.5 w-3.5" />
                <span>{t("nav.history")}</span>
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="primary"
              shape="pill"
              disabled={submitting || (mode === "collection" && selectedSceneIds.size === 0)}
              onClick={() => void handleSubmitBatch()}
            >
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Layers className="h-3.5 w-3.5" />
              )}
              <span>
                {submitting
                  ? t("studio.batchEnqueueing")
                  : t("studio.batchEnqueue", { count: itemCount })}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
