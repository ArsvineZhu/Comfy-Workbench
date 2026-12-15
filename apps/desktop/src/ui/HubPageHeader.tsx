import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { InfoTip } from "./tooltip";
import { cn } from "./utils";

export interface HubPageHeaderProps {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly tip?: string;
  readonly badge?: ReactNode;
  readonly context?: ReactNode;
  readonly className?: string;
  readonly actionsClassName?: string;
  readonly children?: ReactNode;
}

export function HubPageHeader({
  icon: Icon,
  title,
  tip,
  badge,
  context,
  className,
  actionsClassName,
  children,
}: HubPageHeaderProps) {
  return (
    <header className={cn("hub-page-header", className)}>
      <div className="hub-page-header__leading">
        <div className="hub-page-header__title">
          <Icon aria-hidden="true" className="hub-page-header__icon" />
          <h1>{title}</h1>
          {tip ? <InfoTip text={tip} /> : null}
          {badge}
        </div>
        {context ? <div className="hub-page-header__context">{context}</div> : null}
      </div>
      {children ? (
        <div className={cn("hub-page-header__actions", actionsClassName)}>{children}</div>
      ) : null}
    </header>
  );
}
