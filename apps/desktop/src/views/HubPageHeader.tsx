import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { InfoTip } from "@/components/ui/tooltip";

export function HubPageHeader({ icon: Icon, title, tip, badge, context, children }: {
  icon: LucideIcon;
  title: string;
  tip: string;
  badge?: ReactNode;
  context?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="flex shrink-0 items-center gap-2">
          <Icon aria-hidden className="h-4 w-4 text-[var(--geist-blue)]" />
          <h1 className="text-sm font-semibold tracking-tight">{title}</h1>
          <InfoTip text={tip} />
          {badge}
        </div>
        {context}
      </div>
      {children ? <div className="flex flex-wrap items-center gap-2">{children}</div> : null}
    </header>
  );
}
