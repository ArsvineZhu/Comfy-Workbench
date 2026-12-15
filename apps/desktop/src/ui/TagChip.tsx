import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { AlertTriangle } from "lucide-react";
import { useAppearance } from "@/infra/appearance";
import { cn } from "./utils";
import "@/styles/ui/tag-chip.css";

export interface TagChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "ref"> {
  readonly ref?: Ref<HTMLButtonElement>;
  readonly label: string;
  readonly zh?: string;
  readonly meta?: ReactNode;
  readonly nsfw?: boolean;
  readonly redacted?: boolean;
  readonly diagnostic?: "error" | "warning";
  readonly tone?: "default" | "negative" | "added";
  readonly muted?: boolean;
  readonly highlighted?: boolean;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly onLabelClick?: () => void;
}

export function TagChip({
  ref,
  label,
  zh,
  meta,
  nsfw = false,
  redacted = false,
  diagnostic,
  tone = "default",
  muted = false,
  highlighted = false,
  leading,
  trailing,
  onLabelClick,
  className,
  title,
  ...rest
}: TagChipProps) {
  const { showTagTranslations } = useAppearance();
  const dataAttrs = {
    "data-nsfw": nsfw ? "true" : undefined,
    "data-redacted": redacted ? "true" : undefined,
    "data-diagnostic": diagnostic,
    "data-tone": tone !== "default" ? tone : undefined,
    "data-muted": muted ? "true" : undefined,
    "data-highlighted": highlighted ? "true" : undefined,
  };

  const inner = (
    <>
      {leading}
      {diagnostic ? (
        <AlertTriangle className="ui-tag-chip__diag-icon h-3 w-3 shrink-0" aria-hidden="true" />
      ) : null}
      <span className="ui-tag-chip__text">{redacted ? "•••" : label}</span>
      {zh && showTagTranslations && !redacted ? (
        <span className="ui-tag-chip__zh">{zh}</span>
      ) : null}
      {meta !== undefined ? <span className="ui-tag-chip__meta">{meta}</span> : null}
    </>
  );

  if (onLabelClick) {
    return (
      <span {...dataAttrs} title={title} className={cn("ui-tag-chip", className)}>
        <button type="button" onClick={onLabelClick} className="ui-tag-chip__main">
          {inner}
        </button>
        {trailing}
      </span>
    );
  }

  return (
    <button
      ref={ref}
      type="button"
      {...rest}
      {...dataAttrs}
      title={title}
      className={cn("ui-tag-chip cursor-pointer", className)}
    >
      {inner}
      {trailing}
    </button>
  );
}
