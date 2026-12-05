import * as React from "react";
import { cn } from "@/lib/utils";

interface SidebarProps {
  open: boolean;
  width?: number;
  className?: string;
  children: React.ReactNode;
}

export function Sidebar({ open, width, className, children }: SidebarProps) {
  if (!open) {
    return null;
  }
  return (
    <aside
      style={width !== undefined ? { width } : undefined}
      className={cn(
        "shrink-0 border-r border-[var(--border-hairline)] bg-[var(--bg-sidebar)] backdrop-blur-md flex flex-col min-h-0 overflow-hidden",
        className,
      )}
    >
      {children}
    </aside>
  );
}
