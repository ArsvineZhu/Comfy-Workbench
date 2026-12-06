import { Plus } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Button } from "./button";

export function ExpandableField({ label, children, disabled, className }: {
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
    <div className={cn("min-w-0 max-w-full", open ? "w-full" : "w-fit", className)}>
      {!open ? (
        <Button type="button" size="icon-sm" variant="outline" className="h-8 w-8"
          disabled={disabled} aria-label={label} title={label} aria-expanded={false} aria-controls={id}
          onClick={() => setOpen(true)}>
          <Plus className="h-4 w-4" />
        </Button>
      ) : null}
      <div
        id={id}
        ref={field}
        hidden={!open}
        className="w-full transition-[width] duration-150 ease-out starting:w-8 motion-reduce:transition-none"
        onBlur={(event) => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
            setOpen(false);
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}
