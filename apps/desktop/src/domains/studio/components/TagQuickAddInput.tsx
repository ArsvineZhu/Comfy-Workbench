import { useEffect, useRef, useState } from "react";
import { Plus, Search } from "lucide-react";
import type { TagEntry } from "@comfy-workbench/protocol";
import { useAppearance } from "../../../infra/appearance";
import type { MessageKey } from "../../../infra/i18n";
import { useOpQuery } from "../../../infra/query";
import { canonicalTagName } from "../../../infra/tagSyntax";
import { cn } from "../../../ui";
import { formatTagPostCount, useStudioText } from "../model/studioText";

const CATEGORY_MESSAGE_KEYS: Readonly<Record<number, MessageKey>> = {
  0: "studio.generalTags",
  1: "studio.artistTags",
  3: "studio.copyrightTags",
  4: "studio.characterTags",
  5: "studio.metaTags",
};

const EMPTY_CANDIDATES: readonly TagEntry[] = [];

export interface TagQuickAddInputProps {
  readonly placeholder?: string;
  readonly hideNsfw?: boolean;
  readonly className?: string;
  readonly onAddRaw: (raw: string, matchedEntry?: TagEntry) => void;
}

export function TagQuickAddInput({
  placeholder,
  hideNsfw = false,
  className,
  onAddRaw,
}: TagQuickAddInputProps): React.JSX.Element {
  const { t } = useStudioText();
  const { showTagTranslations } = useAppearance();
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [open, setOpen] = useState(false);
  const [lastDataRef, setLastDataRef] = useState<unknown>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const trimmed = query.trim();
  const singleTermQuery = Boolean(
    trimmed && !trimmed.includes(",") && !trimmed.includes("，") && !trimmed.includes("\n"),
  );

  useEffect(() => {
    if (!singleTermQuery) return;
    const timer = setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, 85);
    return () => {
      clearTimeout(timer);
    };
  }, [singleTermQuery, trimmed]);

  const activeSearchTerm = singleTermQuery ? debouncedQuery : "";

  const searchQuery = useOpQuery(
    "dictionary.search",
    {
      query: activeSearchTerm,
      limit: 14,
      hideNsfw,
    },
    { enabled: Boolean(activeSearchTerm) },
  );

  const candidates =
    activeSearchTerm && Array.isArray(searchQuery.data?.items)
      ? searchQuery.data.items
      : EMPTY_CANDIDATES;

  if (searchQuery.data !== lastDataRef) {
    setLastDataRef(searchQuery.data);
    if (activeSearchTerm) {
      setActiveIndex(0);
      setOpen(Array.isArray(searchQuery.data?.items) && searchQuery.data.items.length > 0);
    }
  }

  useEffect(() => {
    const handleOutside = (event: MouseEvent) => {
      if (
        rootRef.current &&
        event.target instanceof Node &&
        !rootRef.current.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
    };
  }, []);

  const visibleCandidates = singleTermQuery ? candidates : EMPTY_CANDIDATES;
  const safeActiveIndex =
    visibleCandidates.length > 0 ? Math.min(activeIndex, visibleCandidates.length - 1) : 0;
  const dropdownOpen = open && visibleCandidates.length > 0;

  const commitRawInput = () => {
    const clean = query.trim();
    if (!clean) return;
    onAddRaw(clean);
    setQuery("");
    setDebouncedQuery("");
    setOpen(false);
  };

  const commitCandidate = (entry: TagEntry) => {
    const formatted = entry.tag.replace(/_/g, " ");
    onAddRaw(formatted, entry);
    setQuery("");
    setDebouncedQuery("");
    setOpen(false);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (dropdownOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((idx) => (idx + 1) % visibleCandidates.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((idx) => (idx - 1 + visibleCandidates.length) % visibleCandidates.length);
        return;
      }
      if (event.key === "Tab") {
        const picked = visibleCandidates[safeActiveIndex];
        if (picked) {
          event.preventDefault();
          commitCandidate(picked);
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
      if (dropdownOpen && !query.includes(",") && !query.includes(":")) {
        const needle = canonicalTagName(query);
        const exact = visibleCandidates.find((c) => c.tag.toLowerCase() === needle);
        const chosen = exact ?? visibleCandidates[safeActiveIndex];
        if (chosen && (event.ctrlKey || event.metaKey || Boolean(exact))) {
          commitCandidate(chosen);
          return;
        }
      }
      commitRawInput();
    }
  };

  return (
    <div ref={rootRef} className={cn("studio-quick-add", className)}>
      <div className="studio-quick-add__field">
        <Search className="studio-quick-add__icon" />
        <input
          type="text"
          value={query}
          onChange={(e) => {
            const next = e.target.value;
            setQuery(next);
            if (!next.trim() || next.includes(",") || next.includes("，")) {
              setOpen(false);
            }
          }}
          onKeyDown={handleKeyDown}
          onFocus={() => {
            if (visibleCandidates.length > 0) setOpen(true);
          }}
          placeholder={placeholder ?? t("studio.quickTagHint")}
          aria-label={t("studio.tag")}
          className="studio-quick-add__input"
        />
        {trimmed ? (
          <button
            type="button"
            onClick={commitRawInput}
            aria-label={t("studio.addTag")}
            className="studio-quick-add__submit"
          >
            <Plus className="h-3 w-3" />
            <span>{t("studio.add")}</span>
          </button>
        ) : null}
      </div>
      {dropdownOpen ? (
        <div
          role="listbox"
          aria-label={t("studio.offlineDictionary")}
          className="studio-quick-add__dropdown"
        >
          {visibleCandidates.map((item, idx) => {
            const catKey = CATEGORY_MESSAGE_KEYS[item.category] ?? "studio.tag";
            return (
              <button
                key={item.tag}
                type="button"
                role="option"
                aria-selected={idx === safeActiveIndex}
                onMouseDown={(e) => {
                  e.preventDefault();
                  commitCandidate(item);
                }}
                className={cn(
                  "studio-quick-add__option",
                  idx === safeActiveIndex && "studio-quick-add__option--active",
                )}
              >
                <span className="studio-quick-add__option-main">
                  <span className="studio-quick-add__option-tag">
                    {item.redacted ? "•••" : item.tag.replace(/_/g, " ")}
                  </span>
                  {item.zh && showTagTranslations && !item.redacted ? (
                    <span className="studio-quick-add__option-zh">{item.zh}</span>
                  ) : null}
                  {item.custom ? (
                    <span className="studio-quick-add__option-custom">
                      {t("studio.customTagBadge")}
                    </span>
                  ) : null}
                </span>
                <span className="studio-quick-add__option-meta">
                  <span>{t(catKey)}</span>
                  {item.count > 0 ? <span>{formatTagPostCount(item.count)}</span> : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
