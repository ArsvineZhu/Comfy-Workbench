import { useState } from "react";
import { History, Layers, Loader2 } from "lucide-react";
import type {
  ControlField, PromptBasePreset, PromptCollection, PromptScene, WorkflowSummary,
} from "@comfy-workbench/protocol";
import { callOp } from "../../../infra/ipc";
import type { WorkspaceTab } from "../../../infra/navigation";
import {
  Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input, SegmentedControl, Select,
  SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "../../../ui";
import { formatWorkbenchErrorMessage, useStudioText } from "../model/studioText";
import {
  formatControlLabel, resolveEffectiveInputAssets, resolveMergedOverridesForSubmit,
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
  const { tr } = useStudioText();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<BatchSweepFormState>(() => ({
    mode: "collection",
    selectedSceneIds: new Set<string>(),
    seedCount: 1,
    explicitSeedsRaw: "",
    sweepControlKey: "__none__",
    sweepValuesRaw: "",
  }));
  const [submitting, setSubmitting] = useState(false);

  const { mode, selectedSceneIds, seedCount, explicitSeedsRaw, sweepControlKey, sweepValuesRaw } = form;

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen && collection) {
      setForm((prev) => ({
        ...prev,
        selectedSceneIds: new Set(collection.scenes.map((s) => s.id)),
      }));
    }
    setOpen(nextOpen);
  };

  const sweepableControls = controls.filter((c) => c.kind === "int" || c.kind === "float" || c.kind === "enum");
  const handleSubmitBatch = async () => {
    const wf = workflowName || workflows[0]?.name || "";
    if (!wf) {
      onNotify(tr("studio.workflowNotSelected", "Select a workflow first"), "error");
      return;
    }
    setSubmitting(true);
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
        await callOp("runs.submitBatch", {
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
        await callOp("runs.submitBatch", {
          kind: "single",
          title: scene ? `${collection?.title ?? "Studio"} / ${scene.title}` : wf,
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
      onNotify(tr("studio.batchEnqueued", "Batch added to the generation queue"));
      setOpen(false);
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    } finally {
      setSubmitting(false);
    }
  };
  const itemCount =
    mode === "collection" ? selectedSceneIds.size * Math.max(1, seedCount) : Math.max(1, seedCount);

  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => handleOpenChange(true)}>
        <Layers className="h-3.5 w-3.5" />
        <span>{tr("studio.batchGenerate", "Batch")}</span>
      </Button>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{tr("studio.batchGenerate", "Batch Generation & Sweeps")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <SegmentedControl
              size="sm"
              value={mode}
              onValueChange={(nextMode) => setForm((prev) => ({ ...prev, mode: nextMode }))}
              options={[
                { value: "collection", label: "Multi-Scene Collection" },
                { value: "single", label: "Seed / Control Sweep" },
              ]}
            />
            {mode === "collection" && collection ? (
              <div className="studio-batch-scenes">
                <div className="studio-batch-scenes__head">
                  <span className="text-xs font-medium">
                    {tr("studio.batchSceneSelection", "Select scenes")} ({selectedSceneIds.size}/{collection.scenes.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const allSelected = selectedSceneIds.size === collection.scenes.length;
                      setForm((prev) => ({
                        ...prev,
                        selectedSceneIds: new Set(allSelected ? [] : collection.scenes.map((s) => s.id)),
                      }));
                    }}
                    className="studio-link-btn"
                  >
                    {selectedSceneIds.size === collection.scenes.length
                      ? tr("studio.batchClearSelection", "Clear")
                      : tr("studio.batchSelectAll", "Select all")}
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
                <span>Seeds per item</span>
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
                  aria-label="Seed count"
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="studio-form-field">
                <span>Explicit seeds (optional)</span>
                <Input
                  value={explicitSeedsRaw}
                  onChange={(e) => setForm((prev) => ({ ...prev, explicitSeedsRaw: e.target.value }))}
                  placeholder="e.g. 101, 202, 303"
                  className="h-8 font-mono text-xs"
                />
              </div>
            </div>
            {sweepableControls.length > 0 ? (
              <div className="studio-batch-sweep-fields">
                <div className="studio-form-field">
                  <span>Parameter sweep (optional)</span>
                  <Select
                    value={sweepControlKey}
                    onValueChange={(nextKey) => setForm((prev) => ({ ...prev, sweepControlKey: nextKey }))}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">No control sweep</SelectItem>
                      {sweepableControls.map((c) => (
                        <SelectItem key={c.key} value={c.key}>{formatControlLabel(c)}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {sweepControlKey !== "__none__" ? (
                  <div className="studio-form-field">
                    <span>Sweep values (comma-separated)</span>
                    <Input
                      value={sweepValuesRaw}
                      onChange={(e) => setForm((prev) => ({ ...prev, sweepValuesRaw: e.target.value }))}
                      placeholder="e.g. 4.5, 5.5, 6.5"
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
                <span>{tr("nav.history", "Batch History")}</span>
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="primary"
              shape="pill"
              disabled={submitting || (mode === "collection" && selectedSceneIds.size === 0)}
              onClick={() => void handleSubmitBatch()}
            >
              {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Layers className="h-3.5 w-3.5" />}
              <span>
                {submitting
                  ? tr("studio.batchEnqueueing", "Submitting batch…")
                  : tr("studio.batchEnqueue", "Queue batch ({count})", { count: itemCount })}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
