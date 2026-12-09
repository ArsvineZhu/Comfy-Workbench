import { cn } from "@/lib/utils";
import "./MetricTile.css";

type MetricTileTone = "default" | "green" | "amber" | "blue";

interface MetricTileProps {
  label: string;
  value: string | number;
  hint?: string;
  tone?: MetricTileTone;
  size?: "sm" | "xs";
  title?: string;
  className?: string;
}

export function MetricTile({
  label,
  value,
  hint,
  tone = "default",
  size = "sm",
  title,
  className,
}: MetricTileProps) {
  return (
    <span
      title={title}
      className={cn(
        "metric-tile",
        size === "xs" && "metric-tile--xs",
        tone !== "default" && `metric-tile--${tone}`,
        className,
      )}
    >
      <span className="metric-tile__label">{label}</span>
      <span className="metric-tile__row">
        <span className={cn("metric-tile__value", tone !== "default" && `metric-tile__value--${tone}`)}>
          {value}
        </span>
        {hint ? <span className="metric-tile__hint">{hint}</span> : null}
      </span>
    </span>
  );
}
