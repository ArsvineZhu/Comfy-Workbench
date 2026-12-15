import { useEffect, useRef, useState } from "react";
import { Plus, Search } from "lucide-react";
import type { TagEntry } from "@comfy-workbench/protocol";
import type { MessageKey } from "../../../infra/i18n";
import { callOp } from "../../../infra/ipc";
import { cn } from "../../../ui";
import { canonicalTagName } from "../model/studioDocument";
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
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<readonly TagEntry[]>(EMPTY_CANDIDATES);
  const [activeIndex, setActiveIndex] = useState(0);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const reqSeqRef = useRef(0);
  const trimmed = query.trim();
  const singleTermQuery = Boolean(
    trimmed && !trimmed.includes(",") && !trimmed.includes("，") && !trimmed.includes("\n"),
  );
  const visibleCandidates = singleTermQuery ? candidates : EMPTY_CANDIDATES;
  const dropdownOpen = open && visibleCandidates.length > 0;

  useEffect(() => {
    if (!singleTermQuery) return;
    const seq = ++reqSeqRef.current;
    const timer = setTimeout(() => {
      void callOp("dictionary.search", {
        query: trimmed,
        limit: 14,
        hideNsfw,
      })
        .then((res) => {
          if (seq !== reqSeqRef.current) return;
          const items = Array.isArray(res?.items) ? res.items : EMPTY_CANDIDATES;
          setCandidates(items);
          setActiveIndex(0);
          setOpen(items.length > 0);
        })
        .catch(() => {
          if (seq !== reqSeqRef.current) return;
          setCandidates(EMPTY_CANDIDATES);
          setOpen(false);
        });
    }, 85);
    return () => {
      clearTimeout(timer);
    };
  }, [hideNsfw, singleTermQuery, trimmed]);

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

  const commitRawInput = () => {
    const clean = query.trim();
    if (!clean) return;
    onAddRaw(clean);
    setQuery("");
    setCandidates(EMPTY_CANDIDATES);
    setOpen(false);
  };

  const commitCandidate = (entry: TagEntry) => {
    const formatted = entry.tag.replace(/_/g, " ");
    onAddRaw(formatted, entry);
    setQuery("");
    setCandidates(EMPTY_CANDIDATES);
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
        const picked = visibleCandidates[activeIndex];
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
        const chosen = exact ?? visibleCandidates[activeIndex];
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
                aria-selected={idx === activeIndex}
                onMouseDown={(e) => {
                  e.preventDefault();
                  commitCandidate(item);
                }}
                className={cn(
                  "studio-quick-add__option",
                  idx === activeIndex && "studio-quick-add__option--active",
                )}
              >
                <span className="studio-quick-add__option-main">
                  <span className="studio-quick-add__option-tag">
                    {item.redacted ? "•••" : item.tag.replace(/_/g, " ")}
                  </span>
                  {item.zh && !item.redacted ? (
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
