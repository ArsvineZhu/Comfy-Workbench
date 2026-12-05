import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 cursor-pointer select-none active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:size-3.5 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        primary: "bg-[var(--cta-bg)] text-[var(--cta-fg)] hover:bg-[var(--cta-hover)]",
        secondary:
          "bg-[var(--bg-elevated)] text-[var(--fg-primary)] border border-[var(--border-hairline)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]",
        outline:
          "border border-[var(--border-hairline)] bg-transparent text-[var(--fg-primary)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]",
        ghost: "text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)]",
        destructive:
          "border border-[var(--geist-red)]/35 bg-[var(--geist-red-soft)] text-[var(--geist-red)] hover:bg-[var(--geist-red)]/20",
      },
      size: {
        sm: "h-7 px-2.5 text-[11px]",
        md: "h-8 px-3.5 text-xs",
        "icon-sm": "h-7 w-7",
      },
      shape: {
        default: "rounded-lg",
        pill: "rounded-full",
      },
    },
    defaultVariants: {
      variant: "secondary",
      size: "md",
      shape: "default",
    },
  },
);

interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export function Button({ className, variant, size, shape, type = "button", ...props }: ButtonProps) {
  return <button type={type} className={cn(buttonVariants({ variant, size, shape }), className)} {...props} />;
}
