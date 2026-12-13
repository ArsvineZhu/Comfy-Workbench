import * as React from "react";
import { cn } from "@/lib/utils";
import "@/styles/components/ui/input.css";

export function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      className={cn(
        "ui-input",
        className,
      )}
      {...props}
    />
  );
}

export function Textarea({ className, ...props }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={cn(
        "ui-input ui-input--multiline",
        className,
      )}
      {...props}
    />
  );
}
