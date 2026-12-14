import { useCallback, useId, useState } from "react";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { Check, Eye, EyeOff, Lock, Trash2, Unlock } from "lucide-react";
import type { LintDiagnostic, LintRule, TagEntry, TagToken } from "@comfy-workbench/protocol";
import { Button, Input, Popover, PopoverContent, PopoverTrigger, Slider, cn } from "../../../ui";
import { formatWeightedTag, parseTagWeight, type SceneTokenListId } from "../model/studioDocument";
import { formatDiagnosticDescription, useStudioText } from "../model/studioText";
import type {
  DraggableTokenData, DroppableTokenTargetData, MoveSceneTokenFn, SceneTokenDestination,
} from "./SceneTokenDnd";

const WEIGHT_PRESETS = [0.75, 0.9, 1.0, 1.1, 1.25, 1.4] as const;

export interface TokenChipPopoverProps {
  readonly token: TagToken;
  readonly entry?: TagEntry;
  readonly diagnostics?: readonly LintDiagnostic[];
  readonly rulesById: ReadonlyMap<string, LintRule>;
  readonly highlighted?: boolean;
  readonly negative?: boolean;
  readonly list: SceneTokenListId;
  readonly destinations: readonly SceneTokenDestination[];
  readonly onUpdate: (patch: Partial<TagToken>) => void;
  readonly onMoveToken: MoveSceneTokenFn;
  readonly onDelete: () => void;
}

export function TokenChipPopover({
  token,
  entry,
  diagnostics = [],
  rulesById,
  highlighted = false,
  negative = false,
  list,
  destinations,
  onUpdate,
  onMoveToken,
  onDelete,
}: TokenChipPopoverProps): React.JSX.Element {
  const { tr } = useStudioText();
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const [draftRaw, setDraftRaw] = useState(token.raw);
  const parsedToken = parseTagWeight(token.raw);
  const parsedDraft = parseTagWeight(draftRaw);
  const [weightValue, setWeightValue] = useState<number>(parsedToken.weight ?? 1.0);
  const isRedacted = Boolean(token.redacted || entry?.redacted);
  const zhGloss = !isRedacted ? entry?.zh : undefined;
  const { listeners, setNodeRef: setDragRef, isDragging } = useDraggable({
    id: token.id,
    data: { id: token.id, list, label: isRedacted ? "•••" : parsedToken.text } satisfies DraggableTokenData,
  });
  const { setNodeRef: setDropRef, isOver } = useDroppable({
    id: `before:${token.id}`,
    data: { list, beforeTokenId: token.id } satisfies DroppableTokenTargetData,
  });
  const bindChipRef = useCallback(
    (el: HTMLButtonElement | null) => {
      setDragRef(el);
      setDropRef(el);
    },
    [setDragRef, setDropRef],
  );

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setDraftRaw(token.raw);
      setWeightValue(parseTagWeight(token.raw).weight ?? 1.0);
    }
    setOpen(nextOpen);
  };

  const hasError = diagnostics.some((d) => d.severity === "error");
  const hasWarning = diagnostics.some((d) => d.severity === "warning");
  const diagnosticTooltip =
    diagnostics.length > 0
      ? diagnostics.map((d) => formatDiagnosticDescription(d, rulesById, tr)).join(" | ")
      : undefined;
  const applyWeightNumber = (nextWeight: number) => {
    const clamped = Math.max(0.1, Math.min(3.0, Math.round(nextWeight * 100) / 100));
    const formatted = formatWeightedTag(draftRaw, clamped);
    if (!formatted) return;
    setWeightValue(clamped);
    setDraftRaw(formatted);
    onUpdate({ raw: formatted });
  };
  const commitDraftText = () => {
    const clean = draftRaw.trim();
    if (!clean) return;
    if (clean !== token.raw) onUpdate({ raw: clean });
    setOpen(false);
  };
  const otherDestinations = destinations.filter((d) => d.list !== list);

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          ref={bindChipRef}
          {...listeners}
          data-token-id={token.id}
          data-token-dragging={isDragging || undefined}
          data-token-drop-over={(isOver && !isDragging) || undefined}
          title={diagnosticTooltip}
          className={cn(
            "studio-token-chip",
            !token.enabled && "studio-token-chip--disabled",
            token.enabled && hasError && "studio-token-chip--error",
            token.enabled && !hasError && hasWarning && "studio-token-chip--warning",
            token.enabled && !hasError && !hasWarning && negative && "studio-token-chip--negative",
            highlighted && "studio-token-chip--highlighted",
          )}
        >
          <span className="studio-token-chip__text">{isRedacted ? "•••" : parsedToken.text}</span>
          {zhGloss ? <span className="studio-token-chip__zh">{zhGloss}</span> : null}
          {parsedToken.weight !== null ? (
            <span className="studio-token-chip__weight">{parsedToken.weight.toFixed(2)}×</span>
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="studio-token-popover">
        <div className="studio-token-popover__section">
          <div className="studio-token-popover__label-row">
            <label htmlFor={`${fieldId}-raw`}>{tr("studio.rawTag", "Original tag")}</label>
            {zhGloss ? <span className="studio-token-popover__gloss">{zhGloss}</span> : null}
          </div>
          <Input
            id={`${fieldId}-raw`}
            value={draftRaw}
            onChange={(e) => {
              const nextVal = e.target.value;
              setDraftRaw(nextVal);
              setWeightValue(parseTagWeight(nextVal).weight ?? 1.0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                commitDraftText();
              }
            }}
            className="font-mono text-xs"
          />
          {entry?.aliases && entry.aliases.length > 0 && !isRedacted ? (
            <div className="studio-token-popover__aliases">≈ {entry.aliases.slice(0, 4).join(", ")}</div>
          ) : null}
        </div>
        <div className="studio-token-popover__section">
          <div className="studio-token-popover__label-row">
            <span>{tr("studio.tagWeight", "Tag weight")}</span>
            <span className="font-mono text-xs">{weightValue.toFixed(2)}×</span>
          </div>
          <Slider
            value={weightValue}
            min={0.2}
            max={2.0}
            step={0.05}
            aria-label={tr("studio.tagWeight", "Tag weight")}
            onValueChange={applyWeightNumber}
          />
          <div className="studio-token-popover__presets">
            {WEIGHT_PRESETS.map((preset) => {
              const active = Math.abs((parsedDraft.weight ?? 1.0) - preset) < 0.015;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => applyWeightNumber(preset)}
                  className={cn(
                    "studio-weight-pill",
                    active && "studio-weight-pill--active",
                  )}
                >
                  {preset.toFixed(2)}×
                </button>
              );
            })}
          </div>
        </div>
        {otherDestinations.length > 0 ? (
          <div className="studio-token-popover__section">
            <div className="studio-token-popover__subhead">{tr("studio.moveTo", "Move to")}</div>
            <div className="studio-token-popover__destinations">
              {otherDestinations.map((dest) => (
                <button
                  key={dest.list}
                  type="button"
                  onClick={() => {
                    onMoveToken(token.id, list, dest.list);
                    setOpen(false);
                  }}
                  className="studio-dest-pill"
                >
                  {dest.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <div className="studio-token-popover__footer">
          <div className="studio-token-popover__footer-group">
            <Button size="sm" variant="ghost" onClick={() => onUpdate({ enabled: !token.enabled })}>
              {token.enabled ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              <span>{token.enabled ? tr("studio.disable", "Disable") : tr("studio.enable", "Enable")}</span>
            </Button>
            <Button size="sm" variant="ghost" onClick={() => onUpdate({ redacted: !token.redacted })}>
              {token.redacted ? <Unlock className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
              <span>{token.redacted ? tr("studio.unredact", "Unhide") : tr("studio.redact", "Hide")}</span>
            </Button>
          </div>
          <div className="studio-token-popover__footer-group">
            <Button
              size="sm"
              variant="destructive"
              aria-label={tr("studio.deleteTag", "Delete tag")}
              onClick={() => {
                onDelete();
                setOpen(false);
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
            <Button size="sm" variant="primary" shape="pill" onClick={commitDraftText}>
              <Check className="h-3.5 w-3.5" />
              <span>{tr("studio.done", "Done")}</span>
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
