import { useCallback, useEffect, useId, useState } from "react";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { Check, Eye, EyeOff, Lock, Trash2, Unlock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { TagToken } from "@/studio/contracts/document";
import type { PromptDiagnosticItem } from "@/studio/document/conflicts";
import { applyWeightToRaw, parseWeightFromRaw } from "@/studio/document/raw";
import { useI18n } from "@/i18n";
import type { SceneTokenList } from "@/studio/document/model";
import type { MoveSceneToken, SceneTokenDestination, SceneTokenSource, SceneTokenTarget } from "./SceneTokenDrag";

interface TokenPopoverProps {
  token: TagToken;
  translation?: string | null;
  issues?: readonly PromptDiagnosticItem[];
  highlighted?: boolean;
  negative?: boolean;
  list: SceneTokenList;
  destinations: SceneTokenDestination[];
  onUpdate: (patch: Partial<TagToken>) => void;
  onMoveToken: MoveSceneToken;
  onDelete: () => void;
}

const WEIGHT_PRESETS = [0.85, 1.0, 1.1, 1.2, 1.35];

export function TokenPopover({
  token,
  translation,
  issues = [],
  highlighted,
  negative,
  list,
  destinations,
  onUpdate,
  onMoveToken,
  onDelete,
}: TokenPopoverProps) {
  const { t } = useI18n();
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [draftRaw, setDraftRaw] = useState(token.raw);
  const parsed = parseWeightFromRaw(draftRaw);
  const [weightInput, setWeightInput] = useState(String(parsed.weight ?? 1.0));
  const { text, weight } = parseWeightFromRaw(token.raw);
  const { listeners, setNodeRef: setSourceRef, isDragging } = useDraggable({
    id: token.id,
    data: { id: token.id, list, label: token.redacted ? "•••" : text } satisfies SceneTokenSource,
  });
  const { setNodeRef: setTargetRef, isOver } = useDroppable({
    id: `before:${token.id}`,
    data: { list, before: token.id } satisfies SceneTokenTarget,
  });
  const setTokenRef = useCallback((node: HTMLButtonElement | null) => {
    setSourceRef(node);
    setTargetRef(node);
  }, [setSourceRef, setTargetRef]);
  const hasError = issues.some((item) => item.severity === "error");
  const hasWarn = issues.some((item) => item.severity === "warning");

  useEffect(() => {
    if (open) {
      setDraftRaw(token.raw);
      const next = parseWeightFromRaw(token.raw);
      setWeightInput(String(next.weight ?? 1.0));
    }
  }, [open, token.raw]);

  const applyWeight = (w: number) => {
    const nextRaw = applyWeightToRaw(draftRaw, w);
    if (!nextRaw) return;
    setDraftRaw(nextRaw);
    setWeightInput(String(parseWeightFromRaw(nextRaw).weight ?? 1));
    onUpdate({ raw: nextRaw });
  };

  const applyWeightInput = () => {
    const value = Number(weightInput);
    if (weightInput.trim() && Number.isFinite(value)) applyWeight(value);
  };

  const commitText = () => {
    const clean = draftRaw.trim();
    if (!clean) {
      return;
    }
    if (clean !== token.raw) {
      onUpdate({ raw: clean });
    }
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          {...listeners}
          ref={setTokenRef}
          data-token-id={token.id}
          data-token-dragging={isDragging || undefined}
          data-token-drop-over={isOver && !isDragging || undefined}
          title={issues.length ? issues.map((item) => item.message).join("；") : undefined}
          className={cn(
            "font-tag inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]",
            "scene-token-handle",
            !token.enabled
              ? "border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--fg-muted)] line-through opacity-60"
              : hasError
                ? "border-[var(--geist-red)]/50 bg-[var(--geist-red-soft)] text-[var(--fg-primary)]"
                : hasWarn
                  ? "border-[var(--geist-amber)]/50 bg-[var(--geist-amber-soft)] text-[var(--fg-primary)]"
                  : negative
                    ? "border-[var(--geist-red)]/30 bg-[var(--geist-red-soft)] text-[var(--fg-primary)] hover:border-[var(--geist-red)]/50"
                    : "border-[var(--border-hairline)] bg-[var(--bg-elevated)] text-[var(--fg-primary)] hover:border-[var(--border-strong)]",
            highlighted && "ring-2 ring-amber-400 ring-offset-2 ring-offset-[var(--bg-surface)]",
          )}
        >
          <span className="font-mono text-[11px]">{token.redacted ? "•••" : text}</span>
          {translation && !token.redacted ? <span className="text-[10px] text-[var(--fg-muted)]">{translation}</span> : null}
          {weight !== null ? (
            <span className="rounded bg-[var(--geist-blue-soft)] px-1 text-[10px] tabular-mono text-[var(--geist-blue)]">
              {weight}×
            </span>
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} aria-label={t("studio.editTag")}
        className="w-80 max-w-[calc(100vw-1rem)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto space-y-3 p-3.5">
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[11px] font-medium text-[var(--fg-secondary)]">
            <label htmlFor={`${inputId}-raw`}>{t("studio.rawTag")}</label>
            {translation ? <span className="text-[var(--geist-blue)] truncate max-w-[160px]">{translation}</span> : null}
          </div>
          <Input
            id={`${inputId}-raw`}
            value={draftRaw}
            onChange={(e) => {
              setDraftRaw(e.target.value);
              const p = parseWeightFromRaw(e.target.value);
              setWeightInput(String(p.weight ?? 1.0));
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                commitText();
              }
            }}
            className="font-mono text-xs"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor={`${inputId}-weight`} className="block text-[11px] font-medium text-[var(--fg-secondary)]">
            {t("studio.tagWeight")}
          </label>
          <div className="flex items-center gap-1.5">
            <Input
              id={`${inputId}-weight`}
              type="number"
              step="0.05"
              min="0.1"
              max="3.0"
              value={weightInput}
              onChange={(e) => setWeightInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  applyWeightInput();
                }
              }}
              className="h-7 w-20 tabular-mono text-xs"
            />
            <Button
              size="sm"
              variant="secondary"
              onClick={applyWeightInput}
            >
              {t("studio.apply")}
            </Button>
          </div>
          <div className="flex flex-wrap gap-1">
            {WEIGHT_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => applyWeight(preset)}
                className={cn(
                  "rounded-md border px-2 py-0.5 text-[11px] tabular-mono cursor-pointer transition-colors",
                  Math.abs((parsed.weight ?? 1.0) - preset) < 0.01
                    ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                    : "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--fg-secondary)] hover:border-[var(--border-strong)]",
                )}
              >
                {preset === 1 ? "1.0×" : `${preset}×`}
              </button>
            ))}
          </div>
        </div>

        {destinations.length > 1 ? (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.moveTo")}</div>
            <div className="flex flex-wrap gap-1">
              {destinations.filter((target) => target.list !== list).map((target) => (
                  <button
                    key={target.list}
                    type="button"
                    onClick={() => {
                      onMoveToken(token.id, list, target.list);
                      setOpen(false);
                    }}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)] cursor-pointer"
                  >
                    {target.label}
                  </button>
                ))}
            </div>
          </div>
        ) : null}

        <div className="flex items-center justify-between border-t border-[var(--border-hairline)] pt-2.5 gap-1">
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onUpdate({ enabled: !token.enabled })}
            >
              {token.enabled ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              {token.enabled ? t("studio.disable") : t("studio.enable")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onUpdate({ redacted: !token.redacted })}
            >
              {token.redacted ? <Unlock className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
              {token.redacted ? t("studio.unredact") : t("studio.redact")}
            </Button>
          </div>
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="destructive"
              aria-label={t("studio.deleteTag")}
              onClick={() => {
                onDelete();
                setOpen(false);
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
            <Button size="sm" variant="primary" shape="pill" onClick={commitText}>
              <Check className="h-3.5 w-3.5" />
              {t("studio.done")}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
