import * as React from "react";
import { Search, X } from "lucide-react";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { Button } from "./button";
import "@/styles/components/ui/search-input.css";

interface SearchInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> {
  value: string;
  onValueChange: (value: string) => void;
}

export function SearchInput({
  value,
  onValueChange,
  className,
  placeholder,
  ...props
}: SearchInputProps) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "ui-search",
        className,
      )}
    >
      <Search className="ui-search__icon" strokeWidth={1.75} />
      <input
        type="text"
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
        placeholder={placeholder}
        className="ui-search__input"
        {...props}
      />
      {value ? (
        <button
          type="button"
          onClick={() => onValueChange("")}
          aria-label={t("search.clear")}
          className="ui-search__clear"
        >
          <X className="ui-search__clear-icon" />
        </button>
      ) : null}
    </div>
  );
}

export function CompactSearchInput({ label, id, value, onValueChange }: {
  label: string;
  id?: string;
  value: string;
  onValueChange: (value: string) => void;
}) {
  const [editing, setEditing] = React.useState(false);
  const root = React.useRef<HTMLDivElement>(null);
  const restoreFocus = React.useRef(false);
  const open = editing || Boolean(value);

  React.useLayoutEffect(() => {
    if (editing) root.current?.querySelector("input")?.focus();
    if (!open && restoreFocus.current) {
      restoreFocus.current = false;
      root.current?.querySelector("button")?.focus();
    }
  }, [editing, open]);

  return (
    <div ref={root} className="motion-compact-search" data-state={open ? "open" : "closed"}
      onBlur={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setEditing(false);
        }
      }}
    >
      {open ? (
        <SearchInput id={id} type="search" aria-label={label} placeholder={label} value={value}
          className="[&>input::-webkit-search-cancel-button]:appearance-none"
          onFocus={() => setEditing(true)}
          onValueChange={(next) => {
            onValueChange(next);
            if (!next) root.current?.querySelector("input")?.focus();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.stopPropagation();
              restoreFocus.current = true;
              onValueChange("");
              setEditing(false);
            }
          }}
        />
      ) : (
        <Button id={id} size="icon-sm" variant="ghost" aria-label={label} title={label} aria-expanded={false}
          onClick={() => setEditing(true)}>
          <Search className="h-3.5 w-3.5" />
        </Button>
      )}
    </div>
  );
}
