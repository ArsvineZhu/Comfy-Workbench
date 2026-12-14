import * as React from "react";
import * as CollapsiblePrimitive from "@radix-ui/react-collapsible";
import { ChevronRight } from "lucide-react";
import { cn } from "./utils";

export interface DisclosureProps {
  title: React.ReactNode;
  badge?: React.ReactNode;
  action?: React.ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  contentClassName?: string;
  children: React.ReactNode;
}

export function Disclosure({
  title,
  badge,
  action,
  defaultOpen = true,
  open,
  onOpenChange,
  className,
  contentClassName,
  children,
}: DisclosureProps) {
  return (
    <CollapsiblePrimitive.Root
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      className={cn("border-b border-[var(--border-hairline)] last:border-b-0", className)}
    >
      <div className="flex items-center gap-2">
        <CollapsiblePrimitive.Trigger className="group flex min-w-0 flex-1 cursor-pointer select-none items-center justify-between gap-2 py-2 text-left text-xs font-medium text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]">
          <span className="flex items-center gap-1.5 truncate">
            <ChevronRight
              className="h-3.5 w-3.5 shrink-0 text-[var(--fg-muted)] transition-transform duration-150 group-data-[state=open]:rotate-90"
              strokeWidth={1.75}
            />
            <span className="truncate">{title}</span>
          </span>
          {badge ? <span className="shrink-0">{badge}</span> : null}
        </CollapsiblePrimitive.Trigger>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      <CollapsiblePrimitive.Content className={cn("motion-collapse pb-3 pt-1", contentClassName)}>
        {children}
      </CollapsiblePrimitive.Content>
    </CollapsiblePrimitive.Root>
  );
}
