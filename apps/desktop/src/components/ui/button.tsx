import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import "@/styles/components/ui/button.css";

const buttonVariants = cva(
  "ui-button",
  {
    variants: {
      variant: {
        primary: "ui-button--primary",
        secondary: "ui-button--secondary",
        outline: "ui-button--outline",
        ghost: "ui-button--ghost",
        destructive: "ui-button--destructive",
      },
      size: {
        sm: "ui-button--sm",
        md: "ui-button--md",
        "icon-sm": "ui-button--icon-sm",
      },
      shape: {
        default: "ui-button--rounded",
        pill: "ui-button--pill",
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
