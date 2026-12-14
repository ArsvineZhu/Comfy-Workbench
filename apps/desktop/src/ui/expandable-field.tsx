import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { Button } from "./button";
import { cn } from "./utils";

export function ExpandableField({
  label,
  children,
  disabled,
  className,
}: {
  label: string;
  children: ReactNode;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  const field = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    if (open) {
      field.current?.querySelector("input")?.focus();
    }
  }, [open]);

  return (
    <div
      className={cn("motion-expandable-field min-w-0 max-w-full", className)}
      data-state={open ? "open" : "closed"}
    >
      {!open ? (
        <Button
          size="icon-sm"
          variant="outline"
          className="h-8 w-8"
          disabled={disabled}
          aria-label={label}
          title={label}
          aria-expanded={false}
          aria-controls={id}
          onClick={() => setOpen(true)}
        >
          <Plus className="h-4 w-4" />
        </Button>
      ) : null}
      <div
        id={id}
        ref={field}
        hidden={!open}
        className="w-full"
        onBlur={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            setOpen(false);
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}
