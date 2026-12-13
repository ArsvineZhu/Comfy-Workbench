import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import "@/styles/components/ui/badge.css";

const badgeVariants = cva(
  "ui-badge",
  {
    variants: {
      variant: {
        default: "ui-badge--default",
        blue: "ui-badge--blue",
        green: "ui-badge--green",
        amber: "ui-badge--amber",
        red: "ui-badge--red",
        outline: "ui-badge--outline",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
