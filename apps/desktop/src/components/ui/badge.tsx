import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight whitespace-nowrap transition-colors",
  {
    variants: {
      variant: {
        default: "border-[var(--border-hairline)] bg-[var(--bg-elevated)] text-[var(--fg-secondary)]",
        primary: "border-transparent bg-[var(--cta-bg)] text-[var(--cta-fg)]",
        blue: "border-[var(--geist-blue)]/35 bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]",
        green: "border-[var(--geist-green)]/35 bg-[var(--geist-green-soft)] text-[var(--geist-green)]",
        amber: "border-[var(--geist-amber)]/35 bg-[var(--geist-amber-soft)] text-[var(--geist-amber)]",
        red: "border-[var(--geist-red)]/35 bg-[var(--geist-red-soft)] text-[var(--geist-red)]",
        outline: "border-[var(--border-hairline)] bg-transparent text-[var(--fg-muted)]",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
