import { useEffect, useState } from "react";
import { Check, Eye, EyeOff, Lock, Trash2, Unlock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { TagSection, TagToken } from "@/studio/contracts/document";
import { applyWeightToRaw, parseWeightFromRaw } from "@/studio/document/raw";
import { useI18n } from "@/i18n";

interface TokenPopoverProps {
  token: TagToken;
  translation?: string | null;
  sections?: TagSection[];
  currentSectionId?: string;
  children: React.ReactNode;
  onUpdate: (patch: Partial<TagToken>) => void;
  onMoveToSection?: (targetSectionId: string) => void;
  onMoveToWardrobe?: () => void;
  onDelete: () => void;
}

const WEIGHT_PRESETS = [0.85, 1.0, 1.1, 1.2, 1.35];

export function TokenPopover({
  token,
  translation,
  sections,
  currentSectionId,
  children,
  onUpdate,
  onMoveToSection,
  onMoveToWardrobe,
  onDelete,
}: TokenPopoverProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [draftRaw, setDraftRaw] = useState(token.raw);
  const parsed = parseWeightFromRaw(draftRaw);
  const [weightInput, setWeightInput] = useState(String(parsed.weight ?? 1.0));

  useEffect(() => {
    if (open) {
      setDraftRaw(token.raw);
      const next = parseWeightFromRaw(token.raw);
      setWeightInput(String(next.weight ?? 1.0));
    }
  }, [open, token.raw]);

  const applyWeight = (w: number) => {
    const nextRaw = applyWeightToRaw(draftRaw, w);
    setDraftRaw(nextRaw);
    setWeightInput(String(w));
    onUpdate({ raw: nextRaw });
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
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-3.5 space-y-3">
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[11px] font-medium text-[var(--fg-secondary)]">
            <span>{t("studio.rawTag")}</span>
            {translation ? <span className="text-[var(--geist-blue)] truncate max-w-[160px]">{translation}</span> : null}
          </div>
          <Input
            value={draftRaw}
            onChange={(e) => {
              setDraftRaw(e.target.value);
              const p = parseWeightFromRaw(e.target.value);
              setWeightInput(String(p.weight ?? 1.0));
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitText();
              }
            }}
            className="font-mono text-xs"
          />
        </div>

        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.tagWeight")}</div>
          <div className="flex items-center gap-1.5">
            <Input
              type="number"
              step="0.05"
              min="0.1"
              max="3.0"
              value={weightInput}
              onChange={(e) => setWeightInput(e.target.value)}
              className="h-7 w-20 tabular-mono text-xs"
            />
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                const n = Number(weightInput);
                if (Number.isFinite(n)) {
                  applyWeight(n);
                }
              }}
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

        {(sections && sections.length > 1 && onMoveToSection) || onMoveToWardrobe ? (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.moveTo")}</div>
            <div className="flex flex-wrap gap-1">
              {onMoveToSection && sections
                ?.filter((s) => s.id !== currentSectionId)
                .map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      onMoveToSection(s.id);
                      setOpen(false);
                    }}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)] cursor-pointer"
                  >
                    {s.title}
                  </button>
                ))}
              {onMoveToWardrobe ? (
                <button
                  type="button"
                  onClick={() => {
                    onMoveToWardrobe();
                    setOpen(false);
                  }}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)] cursor-pointer"
                >
                  {t("studio.wardrobeLayer")}
                </button>
              ) : null}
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
