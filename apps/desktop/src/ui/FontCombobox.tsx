import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Plus } from "lucide-react";
import { useI18n } from "@/infra/i18n";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { SearchInput } from "./search-input";

export interface FontPreset<T extends string> {
  readonly value: T;
  readonly label: string;
}

type FontChoice<T extends string> =
  | { kind: "preset"; option: FontPreset<T>; label: string }
  | { kind: "system" | "typed"; family: string; label: string };

const MAX_SUGGESTIONS = 60;

function matchFonts(fonts: readonly string[], query: string): string[] {
  if (!query) return fonts.slice(0, MAX_SUGGESTIONS);
  const tokens = query.split(/\s+/);
  const matches = fonts.filter((name) => tokens.every((tok) => name.toLowerCase().includes(tok)));
  const rank = (name: string) =>
    name.toLowerCase() === query ? 0 : name.toLowerCase().startsWith(query) ? 1 : 2;
  return matches.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).slice(0, MAX_SUGGESTIONS);
}

export function FontCombobox<T extends string>({
  label,
  presets,
  preset,
  custom,
  fonts,
  onPreset,
  onFont,
}: {
  label: string;
  presets: readonly FontPreset<T>[];
  preset: T;
  custom: string;
  fonts: readonly string[];
  onPreset: (preset: T) => void;
  onFont: (family: string) => void;
}) {
  const { t } = useI18n();
  const listId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [customMode, setCustomMode] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const customName = custom.trim();
  const selected =
    preset === "custom" && customName
      ? customName
      : ((presets.find((item) => item.value === preset) ?? presets[0])?.label ?? label);
  const normalized = query.trim().toLowerCase();

  const choices = useMemo<FontChoice<T>[]>(() => {
    if (!open) return [];
    const available =
      customName && !fonts.some((name) => name.toLowerCase() === customName.toLowerCase())
        ? [customName, ...fonts]
        : fonts;
    const matches: FontChoice<T>[] = customMode
      ? []
      : presets
          .filter((option) => option.label.toLowerCase().includes(normalized))
          .map((option) => ({ kind: "preset", option, label: option.label }));
    for (const family of matchFonts(available, normalized))
      matches.push({ kind: "system", family, label: family });
    if (normalized && !matches.some((option) => option.label.toLowerCase() === normalized)) {
      const family = query.trim();
      matches.push({ kind: "typed", family, label: t("prefs.fontPicker.useFamily", { family }) });
    }
    return matches;
  }, [customMode, customName, fonts, normalized, open, presets, query, t]);

  const isSelected = (choice: FontChoice<T>) =>
    choice.kind === "preset"
      ? choice.option.value === preset
      : preset === "custom" && choice.family.toLowerCase() === customName.toLowerCase();

  const initialIndex = normalized ? 0 : Math.max(0, choices.findIndex(isSelected));
  const index = Math.min(activeIndex ?? initialIndex, choices.length - 1);
  const activeId = index >= 0 ? `${listId}-${index}` : undefined;

  useEffect(() => {
    if (open && activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId, open]);

  const pick = (choice: FontChoice<T>) => {
    if (choice.kind === "preset") {
      if (choice.option.value === "custom") {
        setCustomMode(true);
        setQuery(customName);
        setActiveIndex(null);
        window.requestAnimationFrame(() => searchRef.current?.focus());
        return;
      }
      onPreset(choice.option.value);
    } else {
      onFont(choice.family);
    }
    setCustomMode(false);
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setCustomMode(false);
        if (next) {
          setQuery("");
          setActiveIndex(null);
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`${label} ${selected}`}
          title={selected}
          className="font-picker__trigger"
        >
          <span>{selected}</span>
          <ChevronDown aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="font-picker__popover" aria-label={label} collisionPadding={12}>
        <SearchInput
          ref={searchRef}
          value={query}
          onValueChange={(next) => {
            setQuery(next);
            setActiveIndex(null);
          }}
          placeholder={t("prefs.fontPicker.search")}
          aria-label={t("prefs.fontPicker.search")}
          role="combobox"
          aria-expanded={true}
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={activeId}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || !choices.length) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setActiveIndex(
                (index + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length,
              );
            } else if (event.key === "Enter") {
              event.preventDefault();
              const choice = choices[index];
              if (choice) pick(choice);
            }
          }}
        />
        <div role="listbox" id={listId} aria-label={label} className="font-picker__list">
          {(["preset", "system", "typed"] as const).map((kind) => {
            const rows = choices.filter((option) => option.kind === kind);
            if (!rows.length) return null;
            const group =
              kind === "preset" ? t("prefs.fontPicker.presets") : t("prefs.fontPicker.systemFonts");
            return (
              <div
                key={kind}
                role={kind === "typed" ? undefined : "group"}
                aria-label={kind === "typed" ? undefined : group}
              >
                {kind !== "typed" ? (
                  <div aria-hidden="true" className="font-picker__group-title">
                    {group}
                  </div>
                ) : null}
                {rows.map((choice) => {
                  const optionIndex = choices.indexOf(choice);
                  const chosen = isSelected(choice);
                  return (
                    <button
                      key={choice.label}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      id={`${listId}-${optionIndex}`}
                      aria-selected={chosen}
                      data-active={optionIndex === index || undefined}
                      className="font-picker__option"
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setActiveIndex(optionIndex)}
                      onClick={() => pick(choice)}
                    >
                      {choice.kind === "typed" ? <Plus aria-hidden="true" /> : null}
                      <span
                        style={
                          choice.kind === "system"
                            ? { fontFamily: `${JSON.stringify(choice.family)}, var(--font-ui)` }
                            : undefined
                        }
                      >
                        {choice.label}
                      </span>
                      {chosen ? <Check className="font-picker__check" aria-hidden="true" /> : null}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
