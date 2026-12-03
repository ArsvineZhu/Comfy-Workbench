import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

interface FontComboboxProps {
  value: string;
  fonts: string[];
  placeholder: string;
  onCommit: (nextValue: string) => void;
  className?: string;
  inputClassName?: string;
}

const MAX_SUGGESTIONS = 60;

function matchFonts(fonts: string[], rawQuery: string): string[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) {
    return fonts.slice(0, MAX_SUGGESTIONS);
  }
  const tokens = q.split(/\s+/).filter(Boolean);
  const ranked: Array<{ score: number; name: string }> = [];
  for (const name of fonts) {
    const lower = name.toLowerCase();
    if (!tokens.every((tok) => lower.includes(tok))) {
      continue;
    }
    const score = lower.startsWith(q) ? 0 : lower.includes(q) ? 1 : 2;
    ranked.push({ score, name });
  }
  ranked.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  return ranked.slice(0, MAX_SUGGESTIONS).map((item) => item.name);
}

export function FontCombobox({
  value,
  fonts,
  placeholder,
  onCommit,
  className,
  inputClassName,
}: FontComboboxProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(value);
  const [open, setOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const matches = useMemo(() => matchFonts(fonts, draft), [fonts, draft]);

  useEffect(() => {
    setHighlightIdx((idx) => (matches.length === 0 ? -1 : Math.min(Math.max(0, idx), matches.length - 1)));
  }, [matches.length]);

  useEffect(() => {
    if (!open || highlightIdx < 0 || !listRef.current) {
      return;
    }
    const el = listRef.current.querySelector<HTMLElement>(`[data-font-idx="${highlightIdx}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [open, highlightIdx]);

  const pickFont = (name: string) => {
    setDraft(name);
    setOpen(false);
    if (name !== value) {
      onCommit(name);
    }
  };

  const commitDraft = () => {
    const trimmed = draft.trim();
    setDraft(trimmed);
    setOpen(false);
    if (trimmed !== value) {
      onCommit(trimmed);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        setHighlightIdx(0);
      } else if (matches.length > 0) {
        setHighlightIdx((idx) => (idx + 1) % matches.length);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (open && matches.length > 0) {
        setHighlightIdx((idx) => (idx <= 0 ? matches.length - 1 : idx - 1));
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (open && highlightIdx >= 0 && matches[highlightIdx] && draft.trim() !== matches[highlightIdx]) {
        pickFont(matches[highlightIdx]);
      } else {
        commitDraft();
      }
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };

  return (
    <div className={cn("relative", className)}>
      <div className="relative flex items-center">
        <Input
          value={draft}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onChange={(e) => {
            setDraft(e.target.value);
            setOpen(true);
            setHighlightIdx(0);
          }}
          onBlur={commitDraft}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          aria-expanded={open}
          aria-autocomplete="list"
          className={cn("pr-12", inputClassName)}
        />
        <div className="absolute right-1.5 flex items-center gap-0.5">
          {draft ? (
            <button
              type="button"
              aria-label={t("prefs.fontPicker.clear")}
              title={t("prefs.fontPicker.clear")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setDraft("");
                setHighlightIdx(0);
                onCommit("");
              }}
              className="rounded p-0.5 text-[var(--fg-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)] cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          ) : null}
          <button
            type="button"
            tabIndex={-1}
            aria-label={placeholder}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setOpen((v) => !v)}
            className="rounded p-0.5 text-[var(--fg-muted)] hover:text-[var(--fg-primary)] cursor-pointer"
          >
            <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />
          </button>
        </div>
      </div>

      {open ? (
        <div
          ref={listRef}
          className="absolute right-0 z-50 mt-1 max-h-56 w-64 overflow-y-auto rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1 shadow-xl"
        >
          {fonts.length > 0 ? (
            <div className="px-2 py-1 text-[10px] text-[var(--fg-muted)] border-b border-[var(--border-hairline)] mb-1">
              {t("prefs.fontPicker.countHint", { shown: matches.length, total: fonts.length })}
            </div>
          ) : null}
          {matches.length === 0 ? (
            <div className="px-2 py-3 text-center text-[11px] text-[var(--fg-muted)]">
              {t("prefs.fontPicker.noMatch")}
            </div>
          ) : (
            matches.map((name, idx) => {
              const selected = name.toLowerCase() === value.trim().toLowerCase();
              const active = idx === highlightIdx;
              return (
                <button
                  key={name}
                  type="button"
                  data-font-idx={idx}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setHighlightIdx(idx)}
                  onClick={() => pickFont(name)}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors cursor-pointer",
                    active
                      ? "bg-[var(--geist-blue-soft)] text-[var(--fg-primary)]"
                      : "text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)]",
                  )}
                >
                  <span className="truncate" style={{ fontFamily: `"${name}", var(--font-ui)` }}>
                    {name}
                  </span>
                  {selected ? <Check className="h-3 w-3 shrink-0 text-[var(--geist-blue)]" /> : null}
                </button>
              );
            })
          )}
        </div>
      ) : null}
    </div>
  );
}
