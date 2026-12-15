import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Boxes, CheckCircle2, Loader2, RefreshCw } from "lucide-react";
import type { ModelEntry, PromptCollection } from "@comfy-workbench/protocol";
import { callOp } from "../../../infra/ipc";
import {
  Badge,
  Button,
  SearchInput,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  cn,
  formatBytes,
} from "../../../ui";
import { formatWorkbenchErrorMessage, shortModelLabel, useStudioText } from "../model/studioText";

type ModelCategoryFilter = "all" | "lora" | "checkpoint" | "vae";

interface UnifiedModelCardItem {
  readonly id: string;
  readonly saveAs: string;
  readonly displayName: string;
  readonly category: Exclude<ModelCategoryFilter, "all">;
  readonly group: string;
  readonly source: string;
  readonly bytes: number;
  readonly installed: boolean;
  readonly verified: boolean;
}

function classifyModelDestination(dest: string): Exclude<ModelCategoryFilter, "all"> {
  const lower = dest.toLowerCase();
  if (
    lower.includes("checkpoint") ||
    lower.includes("unet") ||
    lower.includes("diffusion_models")
  ) {
    return "checkpoint";
  }
  if (lower.includes("lora")) {
    return "lora";
  }
  return "vae";
}

function buildUnifiedModelList(
  catalogItems: readonly ModelEntry[],
  studioCheckpoints: readonly string[],
  studioLoras: readonly string[],
): UnifiedModelCardItem[] {
  const byKey = new Map<string, UnifiedModelCardItem>();
  for (const entry of catalogItems) {
    const spec = entry.spec;
    const category = classifyModelDestination(spec.dest);
    const key = `${category}:${spec.saveAs}`;
    byKey.set(key, {
      id: spec.id || key,
      saveAs: spec.saveAs,
      displayName: shortModelLabel(spec.saveAs) || spec.saveAs,
      category,
      group: spec.group || category,
      source: spec.source || "catalog",
      bytes: spec.bytes,
      installed: Boolean(spec.installed),
      verified: Boolean(spec.verified),
    });
  }
  for (const ckpt of studioCheckpoints) {
    const clean = ckpt.trim();
    if (!clean) continue;
    const key = `checkpoint:${clean}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        id: key,
        saveAs: clean,
        displayName: shortModelLabel(clean) || clean,
        category: "checkpoint",
        group: "comfyui",
        source: "local",
        bytes: 0,
        installed: true,
        verified: false,
      });
    }
  }
  for (const lora of studioLoras) {
    const clean = lora.trim();
    if (!clean) continue;
    const key = `lora:${clean}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        id: key,
        saveAs: clean,
        displayName: shortModelLabel(clean) || clean,
        category: "lora",
        group: "comfyui",
        source: "local",
        bytes: 0,
        installed: true,
        verified: false,
      });
    }
  }
  return [...byKey.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
}

async function fetchModelInventorySnapshot(): Promise<readonly UnifiedModelCardItem[]> {
  const [modelsRes, mediaRes] = await Promise.allSettled([
    callOp("models.list", {}),
    callOp("assets.studioMedia.models", {}),
  ]);
  const catalogItems =
    modelsRes.status === "fulfilled" && Array.isArray(modelsRes.value?.items)
      ? modelsRes.value.items
      : [];
  const checkpoints =
    mediaRes.status === "fulfilled" && Array.isArray(mediaRes.value?.checkpoints)
      ? mediaRes.value.checkpoints
      : [];
  const loras =
    mediaRes.status === "fulfilled" && Array.isArray(mediaRes.value?.loras)
      ? mediaRes.value.loras
      : [];
  return buildUnifiedModelList(catalogItems, checkpoints, loras);
}

export interface NativeModelLibraryProps {
  readonly collection: PromptCollection | null;
  readonly onBindModel: (
    slot: "checkpoint" | "characterLora" | "styleLora",
    modelName: string,
  ) => void;
  readonly onModelsRefreshed: () => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

export function NativeModelLibrary({
  collection,
  onBindModel,
  onModelsRefreshed,
  onNotify,
}: NativeModelLibraryProps): React.JSX.Element {
  const { t } = useStudioText();
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const [filterState, setFilterState] = useState<{
    readonly category: ModelCategoryFilter;
    readonly group: string;
    readonly installedOnly: boolean;
    readonly query: string;
  }>({
    category: "all",
    group: "__all__",
    installedOnly: false,
    query: "",
  });
  const [inventoryState, setInventoryState] = useState<{
    readonly loading: boolean;
    readonly scanning: boolean;
    readonly items: readonly UnifiedModelCardItem[];
  }>({
    loading: true,
    scanning: false,
    items: [],
  });

  useEffect(() => {
    let cancelled = false;
    void fetchModelInventorySnapshot()
      .then((items) => {
        if (!cancelled) {
          setInventoryState({ loading: false, scanning: false, items });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setInventoryState({ loading: false, scanning: false, items: [] });
          onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleScanModels = useCallback(async () => {
    setInventoryState((prev) => ({ ...prev, scanning: true }));
    try {
      await callOp("models.scan", {});
      const items = await fetchModelInventorySnapshot();
      setInventoryState({ loading: false, scanning: false, items });
      onModelsRefreshed();
      onNotifyRef.current(t("studio.modelsScanned", { count: items.length }));
    } catch (err) {
      setInventoryState((prev) => ({ ...prev, scanning: false }));
      onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
    }
  }, [onModelsRefreshed, t]);

  const availableGroups = useMemo(() => {
    const groups = new Set<string>();
    for (const item of inventoryState.items) {
      if (item.group) groups.add(item.group);
    }
    return [...groups].sort();
  }, [inventoryState.items]);

  const filteredItems = useMemo(() => {
    const q = filterState.query.trim().toLowerCase();
    return inventoryState.items.filter((item) => {
      if (filterState.category !== "all" && item.category !== filterState.category) return false;
      if (filterState.group !== "__all__" && item.group !== filterState.group) return false;
      if (filterState.installedOnly && !item.installed) return false;
      if (!q) return true;
      return (
        item.displayName.toLowerCase().includes(q) ||
        item.saveAs.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q)
      );
    });
  }, [filterState, inventoryState.items]);

  const boundCheckpoint = collection?.modelBinding.checkpoint ?? "";
  const boundCharacterLora = collection?.modelBinding.characterLora?.name ?? "";
  const boundStyleLora = collection?.modelBinding.styleLora?.name ?? "";

  return (
    <div className="studio-models-view" data-testid="studio-models-view">
      <div className="studio-models-view__toolbar">
        <SegmentedControl
          size="sm"
          value={filterState.category}
          onValueChange={(category) => setFilterState((prev) => ({ ...prev, category }))}
          options={[
            { value: "all", label: t("studio.allTags") },
            { value: "lora", label: t("studio.loraLibrary") },
            { value: "checkpoint", label: t("studio.checkpoints") },
            { value: "vae", label: t("studio.vaeModels") },
          ]}
          aria-label={t("studio.modelLibrary")}
        />
        <div className="studio-models-view__toolbar-right">
          {availableGroups.length > 0 ? (
            <Select
              value={filterState.group}
              onValueChange={(group) => setFilterState((prev) => ({ ...prev, group }))}
            >
              <SelectTrigger className="w-36" aria-label={t("studio.allModelGroups")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">{t("studio.allModelGroups")}</SelectItem>
                {availableGroups.map((group) => (
                  <SelectItem key={group} value={group}>
                    {group}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <label className="studio-models-view__switch">
            <span>{t("studio.installedOnly")}</span>
            <Switch
              checked={filterState.installedOnly}
              onCheckedChange={(installedOnly) =>
                setFilterState((prev) => ({ ...prev, installedOnly }))
              }
              aria-label={t("studio.installedOnly")}
            />
          </label>
          <div className="studio-models-view__search">
            <SearchInput
              value={filterState.query}
              onValueChange={(query) => setFilterState((prev) => ({ ...prev, query }))}
              placeholder={t("studio.filterModels")}
            />
          </div>
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={inventoryState.loading || inventoryState.scanning}
            aria-label={t("studio.refreshModels")}
            title={t("studio.refreshModels")}
            onClick={() => void handleScanModels()}
          >
            <RefreshCw
              className={cn(
                "h-3.5 w-3.5",
                (inventoryState.loading || inventoryState.scanning) && "animate-spin",
              )}
            />
          </Button>
        </div>
      </div>

      <div className="studio-models-view__body">
        {inventoryState.loading && filteredItems.length === 0 ? (
          <div className="studio-loading-screen">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t("studio.loadingModels")}</span>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="studio-fallback-empty">{t("studio.noModels")}</div>
        ) : (
          <div className="studio-models-grid">
            {filteredItems.map((item) => {
              const isBoundCkpt = item.category === "checkpoint" && boundCheckpoint === item.saveAs;
              const isBoundChar = item.category === "lora" && boundCharacterLora === item.saveAs;
              const isBoundStyle = item.category === "lora" && boundStyleLora === item.saveAs;

              return (
                <div
                  key={`${item.category}:${item.saveAs}`}
                  className={cn(
                    "studio-model-card",
                    (isBoundCkpt || isBoundChar || isBoundStyle) && "studio-model-card--bound",
                  )}
                >
                  <div className="studio-model-card__top">
                    <div className="studio-model-card__icon">
                      <Boxes className="h-5 w-5 opacity-60" />
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="truncate text-xs font-semibold">{item.displayName}</div>
                      <div
                        className="truncate font-mono text-[10px] text-[var(--fg-muted)]"
                        title={item.saveAs}
                      >
                        {item.saveAs}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={item.installed ? "green" : "amber"}>
                          {item.installed ? t("env.modelInstalled") : t("env.modelPending")}
                        </Badge>
                        <Badge variant="outline">{item.group}</Badge>
                        {item.bytes > 0 ? (
                          <Badge variant="outline" className="font-mono">
                            {formatBytes(item.bytes)}
                          </Badge>
                        ) : null}
                        {item.verified ? (
                          <CheckCircle2 className="h-3.5 w-3.5 text-[var(--geist-green)]" />
                        ) : null}
                        {isBoundCkpt ? (
                          <Badge variant="blue">{t("studio.boundCheckpointBadge")}</Badge>
                        ) : null}
                        {isBoundChar ? (
                          <Badge variant="blue">{t("studio.boundCharacterBadge")}</Badge>
                        ) : null}
                        {isBoundStyle ? (
                          <Badge variant="blue">{t("studio.boundStyleBadge")}</Badge>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  {item.category === "checkpoint" || item.category === "lora" ? (
                    <div className="studio-model-card__actions">
                      {item.category === "checkpoint" ? (
                        <Button
                          size="sm"
                          variant={isBoundCkpt ? "primary" : "secondary"}
                          onClick={() => {
                            onBindModel("checkpoint", item.saveAs);
                            onNotify(t("studio.checkpointSet"));
                          }}
                        >
                          {t("studio.setAsCheckpoint")}
                        </Button>
                      ) : (
                        <>
                          <Button
                            size="sm"
                            variant={isBoundChar ? "primary" : "secondary"}
                            onClick={() => {
                              onBindModel("characterLora", item.saveAs);
                              onNotify(t("studio.characterLoraSet"));
                            }}
                          >
                            {t("studio.setAsCharacter")}
                          </Button>
                          <Button
                            size="sm"
                            variant={isBoundStyle ? "primary" : "ghost"}
                            onClick={() => {
                              onBindModel("styleLora", item.saveAs);
                              onNotify(t("studio.styleLoraSet"));
                            }}
                          >
                            {t("studio.setAsStyle")}
                          </Button>
                        </>
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
