import * as React from "react";
import { cn } from "@/lib/utils";
import "@/styles/components/ui/sidebar.css";

interface SidebarProps {
  open: boolean;
  width?: number;
  desktopWidth?: number;
  className?: string;
  children: React.ReactNode;
}

export function Sidebar({ open, width, desktopWidth = 236, className, children }: SidebarProps) {
  return (
    <aside
      style={{
        "--sidebar-width": width !== undefined ? `${width}px` : "100%",
        "--sidebar-desktop-width": `${desktopWidth}px`,
      } as React.CSSProperties}
      data-state={open ? "open" : "closed"}
      data-layout={width !== undefined ? "horizontal" : "responsive"}
      aria-hidden={!open}
      inert={!open}
      className={cn(
        "ui-sidebar",
        className,
      )}
    >
      <div className="ui-sidebar__content">{children}</div>
    </aside>
  );
}
