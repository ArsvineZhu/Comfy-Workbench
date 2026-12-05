import { useEffect, useMemo, useState } from "react";
import { Boxes, ChevronDown, Sparkles, X } from "lucide-react";
import type { ControlValue } from "@/api/history";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SearchInput } from "@/components/ui/search-input";
import { cn, shortModelName } from "@/lib/utils";
import { studioApi } from "@/studio/api";
import type { ModelCatalogItem } from "@/studio/contracts/media";
import type { WorkflowControlField } from "@/studio/contracts/workflow";
import {
  findCharacterLoraControl,
  findCheckpointControl,
  findStyleLoraControl,
} from "@/studio/lib/workflowControls";
import type { ApplyWorkflowPatchOptions } from "@/studio/lib/workflowState";

type ModelTab = "checkpoint" | "characterLora" | "styleLora";

interface QuickModelPopoverProps {
  controls: WorkflowControlField[];
  values: Record<string, ControlValue>;
  onPatchValues: (patch: Record<string, ControlValue>, opts?: ApplyWorkflowPatchOptions) => void;
  onInsertTriggerWord?: (trigger: string) => void;
  className?: string;
}

const MODEL_TABS: Array<{ id: ModelTab; label: string }> = [
  { id: "checkpoint", label: "底模" },
  { id: "characterLora", label: "角色 LoRA" },
  { id: "styleLora", label: "画风 LoRA" },
];

export function QuickModelPopover({
  controls,
  values,
  onPatchValues,
  onInsertTriggerWord,
  className,
}: QuickModelPopoverProps) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<ModelTab>("checkpoint");
  const [query, setQuery] = useState("");
  const [allCatalog, setAllCatalog] = useState<ModelCatalogItem[]>([]);

  const ckptField = findCheckpointControl(controls);
  const charLoraField = findCharacterLoraControl(controls);
  const styleLoraField = findStyleLoraControl(controls);

  const currentCkpt = ckptField ? String(values[ckptField.key] ?? ckptField.defaultValue ?? "") : "";
  const currentCharLora = charLoraField ? String(values[charLoraField.key] ?? charLoraField.defaultValue ?? "") : "";
  const currentStyleLora = styleLoraField ? String(values[styleLoraField.key] ?? styleLoraField.defaultValue ?? "") : "";

  const shortCkpt = shortModelName(currentCkpt) || "模型选择";
  const shortChar = currentCharLora && currentCharLora !== "None" ? shortModelName(currentCharLora) : "";
  const triggerTip = shortChar ? `${shortCkpt} · ${shortChar}` : shortCkpt;

  const activeField = tab === "checkpoint" ? ckptField : tab === "characterLora" ? charLoraField : styleLoraField;
  const activeValue = tab === "checkpoint" ? currentCkpt : tab === "characterLora" ? currentCharLora : currentStyleLora;
  const apiKind: "checkpoint" | "lora" = tab === "checkpoint" ? "checkpoint" : "lora";

  useEffect(() => {
    if (!open) {
      return;
    }
    let cancelled = false;
    void studioApi
      .listModels(apiKind)
      .then((res) => {
        if (!cancelled) {
          setAllCatalog(res.items);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAllCatalog([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [apiKind, open]);

  const catalog = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return allCatalog;
    }
    return allCatalog.filter((item) =>
      `${item.name} ${item.relativePath} ${item.triggerWords.join(" ")}`.toLowerCase().includes(q),
    );
  }, [allCatalog, query]);

  const applySelection = (item: ModelCatalogItem) => {
    if (!activeField) {
      return;
    }
    onPatchValues({ [activeField.key]: item.relativePath }, { targetScope: "collection" });
    if (item.kind === "lora" && onInsertTriggerWord && item.triggerWords.length > 0) {
      onInsertTriggerWord(item.triggerWords[0] ?? "");
    }
    setOpen(false);
  };

  const clearActiveLora = () => {
    if (!activeField || tab === "checkpoint") {
      return;
    }
    const emptyVal = activeField.options?.includes("None") ? "None" : "";
    onPatchValues({ [activeField.key]: emptyVal }, { targetScope: "collection" });
    setOpen(false);
  };

  const hasClearableLora = tab !== "checkpoint" && Boolean(activeField) && Boolean(activeValue && activeValue !== "None");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={triggerTip}
          className={cn(
            "inline-flex h-7 min-w-0 max-w-full items-center justify-between gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--fg-primary)] hover:border-[var(--border-strong)] cursor-pointer",
            className,
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Boxes className="h-3.5 w-3.5 shrink-0 text-[var(--geist-blue)]" />
            <span className="truncate">{shortCkpt}</span>
          </span>
          <ChevronDown className="h-3 w-3 shrink-0 text-[var(--fg-muted)]" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[420px] max-w-[92vw] p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex rounded-full border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-0.5 text-[11px]">
            {MODEL_TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={cn(
                  "rounded-full px-2.5 py-1 font-medium cursor-pointer transition-colors",
                  tab === item.id ? "bg-[var(--bg-surface)] text-[var(--fg-primary)]" : "text-[var(--fg-muted)]",
                )}
              >
                {item.label}
              </button>
            ))}
          </div>
          <span className="text-[10px] tabular-mono text-[var(--fg-muted)]">{catalog.length} 项</span>
        </div>

        <SearchInput value={query} onValueChange={setQuery} placeholder="搜索本地模型或触发词…" />

        {hasClearableLora ? (
          <div className="flex items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/60 px-2.5 py-1.5 text-[11px]">
            <span className="truncate font-mono text-[var(--fg-secondary)]" title={activeValue}>
              当前：{shortModelName(activeValue)}
            </span>
            <button
              type="button"
              onClick={clearActiveLora}
              className="inline-flex shrink-0 items-center gap-1 text-[10px] text-[var(--fg-muted)] hover:text-[var(--geist-red)] cursor-pointer"
            >
              <X className="h-3 w-3" />
              清除
            </button>
          </div>
        ) : null}

        <div className="max-h-64 overflow-y-auto space-y-1 pr-0.5">
          {!activeField ? (
            <div className="py-6 text-center text-xs text-[var(--fg-muted)]">当前工作流未暴露该模型槽位</div>
          ) : catalog.length === 0 ? (
            <div className="py-6 text-center text-xs text-[var(--fg-muted)]">未匹配到可用模型</div>
          ) : (
            catalog.slice(0, 60).map((item) => {
              const selected = activeValue === item.relativePath;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => applySelection(item)}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors cursor-pointer",
                    selected
                      ? "border-[var(--geist-blue)]/50 bg-[var(--sidebar-active)] text-[var(--geist-blue)]"
                      : "border-transparent hover:bg-[var(--bg-elevated)] text-[var(--fg-primary)]",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{item.name}</div>
                    <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]">{item.relativePath}</div>
                  </div>
                  {item.triggerWords.length > 0 ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--geist-blue-soft)] px-2 py-0.5 text-[10px] text-[var(--geist-blue)] shrink-0">
                      <Sparkles className="h-2.5 w-2.5" />
                      {item.triggerWords[0]}
                    </span>
                  ) : null}
                </button>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
