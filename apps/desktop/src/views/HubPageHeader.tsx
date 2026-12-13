import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { InfoTip } from "@/components/ui/tooltip";
import "@/styles/views/HubPageHeader.css";

export function HubPageHeader({ icon: Icon, title, tip, badge, context, children }: {
  icon: LucideIcon;
  title: string;
  tip: string;
  badge?: ReactNode;
  context?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="hub-page-header">
      <div className="hub-page-header__leading">
        <div className="hub-page-header__title">
          <Icon aria-hidden className="hub-page-header__icon" />
          <h1>{title}</h1>
          <InfoTip text={tip} />
          {badge}
        </div>
        {context ? <div className="hub-page-header__context">{context}</div> : null}
      </div>
      {children ? <div className="hub-page-header__actions">{children}</div> : null}
    </header>
  );
}
