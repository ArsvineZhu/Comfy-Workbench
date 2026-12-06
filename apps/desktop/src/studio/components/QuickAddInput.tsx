import { useEffect, useRef, useState } from "react";
import { Plus, Search } from "lucide-react";
import { useKeywordSearch } from "@/hooks/useKeywordSearch";
import { useShowTagTranslations } from "@/hooks/useTagTranslations";
import { formatTagCount, toCanonicalTagKey } from "@/lib/tagNormalize";
import { cn } from "@/lib/utils";
import type { TagCandidate } from "@/studio/integrations/keyword/keywordTypes";
import { useI18n } from "@/i18n";

interface QuickAddInputProps {
  placeholder?: string;
  onAddRaw: (raw: string, fromSearch?: TagCandidate) => void;
  className?: string;
}

export function QuickAddInput({ placeholder, onAddRaw, className }: QuickAddInputProps) {
  const { t } = useI18n();
  const showZh = useShowTagTranslations();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const clean = query.trim();
  const searchEnabled = Boolean(clean && !clean.includes(",") && !clean.includes("，") && !clean.includes("\n"));
  const candidates = useKeywordSearch(query, { enabled: searchEnabled, limit: 16, debounceMs: 90 });

  useEffect(() => {
    setActiveIndex(0);
    setOpen(searchEnabled && candidates.length > 0);
  }, [candidates, searchEnabled]);

  useEffect(() => {
    const handleOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, []);

  const submitRaw = () => {
    const trimmed = query.trim();
    if (!trimmed) {
      return;
    }
    onAddRaw(trimmed);
    setQuery("");
    setOpen(false);
  };

  const selectCandidate = (item: TagCandidate) => {
    const formatted = item.canonical.replaceAll("_", " ");
    onAddRaw(formatted, item);
    setQuery("");
    setOpen(false);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (open && candidates.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((idx) => (idx + 1) % candidates.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((idx) => (idx - 1 + candidates.length) % candidates.length);
        return;
      }
      if (event.key === "Tab") {
        const picked = candidates[activeIndex];
        if (picked) {
          event.preventDefault();
          selectCandidate(picked);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        return;
      }
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (open && candidates.length > 0 && !query.includes(",") && !query.includes(":")) {
        const canonicalNeedle = toCanonicalTagKey(query);
        const exact = candidates.find((c) => c.canonical.toLowerCase() === canonicalNeedle);
        const picked = exact ?? candidates[activeIndex];
        if (picked && (event.ctrlKey || event.metaKey || exact)) {
          selectCandidate(picked);
          return;
        }
      }
      submitRaw();
    }
  };

  return (
    <div ref={containerRef} className={cn("relative", className)}>
      <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 h-8 focus-within:border-[var(--focus-ring)] transition-colors">
        <Search className="h-3.5 w-3.5 shrink-0 text-[var(--fg-muted)]" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          onFocus={() => {
            if (candidates.length > 0) {
              setOpen(true);
            }
          }}
          placeholder={placeholder ?? t("studio.quickTagHint")}
          aria-label={t("studio.tag")}
          className="w-full min-w-0 bg-transparent text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-muted)] focus:outline-none"
        />
        {query.trim() ? (
          <button
            type="button"
            onClick={submitRaw}
            aria-label={t("studio.addTag")}
            className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded-md bg-[var(--cta-bg)] px-2 text-[11px] font-medium text-[var(--cta-fg)] hover:bg-[var(--cta-hover)] cursor-pointer"
          >
            <Plus className="h-3 w-3" />
            {t("studio.add")}
          </button>
        ) : null}
      </div>

      {open && candidates.length > 0 ? (
        <div className="surface-glass motion-view absolute left-0 right-0 top-9 z-40 max-h-72 overflow-y-auto rounded-xl border p-1 shadow-[var(--shadow-overlay)]">
          {candidates.map((item, idx) => (
            <button
              key={item.canonical}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                selectCandidate(item);
              }}
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer",
                idx === activeIndex
                  ? "bg-[var(--sidebar-active)] text-[var(--geist-blue)]"
                  : "text-[var(--fg-primary)] hover:bg-[var(--bg-elevated)]",
              )}
            >
              <div className="min-w-0 flex items-center gap-2">
                <span className="font-mono text-[11px] font-medium truncate">
                  {item.canonical.replaceAll("_", " ")}
                </span>
                {showZh && item.translation ? (
                  <span className="text-[11px] text-[var(--fg-secondary)] truncate">{item.translation}</span>
                ) : null}
                {item.aliasFrom ? (
                  <span className="text-[10px] text-[var(--fg-muted)] truncate">≈ {item.aliasFrom.replaceAll("_", " ")}</span>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5 shrink-0 text-[10px] text-[var(--fg-muted)] tabular-mono">
                <span>{item.category}</span>
                {item.count > 0 ? <span>{formatTagCount(item.count)}</span> : null}
              </div>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
