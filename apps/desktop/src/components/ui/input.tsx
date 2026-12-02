import * as React from "react";
import { cn } from "@/lib/utils";

export function Input({ className, type, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      type={type}
      className={cn(
        "flex h-8 w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-1 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-muted)] transition-colors focus-visible:outline-none focus-visible:border-[var(--geist-blue)] disabled:cursor-not-allowed disabled:opacity-50",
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
        "flex min-h-[80px] w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 py-2 text-xs leading-relaxed text-[var(--fg-primary)] placeholder:text-[var(--fg-muted)] transition-colors focus-visible:outline-none focus-visible:border-[var(--geist-blue)] disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}
