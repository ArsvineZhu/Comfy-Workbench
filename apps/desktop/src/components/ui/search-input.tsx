import * as React from "react";
import { Search, X } from "lucide-react";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { Button } from "./button";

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
        "relative flex h-8 w-full items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 text-xs transition-colors focus-within:border-[var(--focus-ring)]",
        className,
      )}
    >
      <Search className="mr-1.5 h-3.5 w-3.5 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.75} />
      <input
        type="text"
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
        placeholder={placeholder}
        className="w-full bg-transparent text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-muted)] focus:outline-none"
        {...props}
      />
      {value ? (
        <button
          type="button"
          onClick={() => onValueChange("")}
          aria-label={t("search.clear")}
          className="ml-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[var(--fg-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)] cursor-pointer"
        >
          <X className="h-3 w-3" />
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
    <div ref={root} className={open ? "w-full min-w-0" : "shrink-0"}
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
