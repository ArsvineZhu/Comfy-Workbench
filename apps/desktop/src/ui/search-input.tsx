import * as React from "react";
import { Search, X } from "lucide-react";
import { useI18n } from "@/infra/i18n";
import { Button } from "./button";
import { cn } from "./utils";

export interface SearchInputProps extends Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  "value" | "onChange"
> {
  readonly ref?: React.Ref<HTMLInputElement>;
  value: string;
  onValueChange: (value: string) => void;
}

export function SearchInput({
  ref,
  value,
  onValueChange,
  className,
  placeholder,
  ...props
}: SearchInputProps) {
  const { t } = useI18n();
  return (
    <div className={cn("ui-search", className)}>
      <Search className="ui-search__icon" strokeWidth={1.75} />
      <input
        ref={ref}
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

export function CompactSearchInput({
  label,
  id,
  value,
  onValueChange,
}: {
  label: string;
  id?: string;
  value: string;
  onValueChange: (value: string) => void;
}) {
  const [editing, setEditing] = React.useState(false);
  const root = React.useRef<HTMLDivElement>(null);
  const open = editing || Boolean(value);

  React.useLayoutEffect(() => {
    if (editing) {
      root.current?.querySelector("input")?.focus();
    }
  }, [editing]);

  return (
    <div
      ref={root}
      className="motion-compact-search"
      data-state={open ? "open" : "closed"}
      onBlur={(event) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          setEditing(false);
        }
      }}
    >
      {open ? (
        <SearchInput
          id={id}
          aria-label={label}
          placeholder={label}
          value={value}
          onValueChange={onValueChange}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              onValueChange("");
              setEditing(false);
            }
          }}
        />
      ) : (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          title={label}
          onClick={() => setEditing(true)}
        >
          <Search className="h-3.5 w-3.5" />
        </Button>
      )}
    </div>
  );
}
