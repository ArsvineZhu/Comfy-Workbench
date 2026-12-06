import { Eye, EyeOff, Layers } from "lucide-react";
import { Disclosure } from "@/components/ui/disclosure";
import { cn } from "@/lib/utils";
import type { PromptDiagnosticItem } from "@/studio/document/conflicts";
import type { ResolvedScenePrompt } from "@/studio/document/inheritance";
import { stripWeightFromRaw } from "@/studio/document/raw";
import { useI18n } from "@/i18n";

interface InheritedContextStripProps {
  resolved: ResolvedScenePrompt;
  translations: ReadonlyMap<string, string | null>;
  diagnosticsByTokenId?: ReadonlyMap<string, PromptDiagnosticItem[]>;
  highlightedTokenId?: string | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onToggleSuppress: (tokenId: string) => void;
}

export function InheritedContextStrip({
  resolved,
  translations,
  diagnosticsByTokenId,
  highlightedTokenId,
  open,
  onOpenChange,
  onToggleSuppress,
}: InheritedContextStripProps) {
  const { t } = useI18n();
  const all = [...resolved.inheritedPositive, ...resolved.inheritedNegative];
  if (all.length === 0) {
    return null;
  }

  return (
    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-1.5 shadow-[var(--shadow-card)]">
      <Disclosure
        defaultOpen={false}
        {...(open !== undefined ? { open } : {})}
        {...(onOpenChange ? { onOpenChange } : {})}
        title={
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--fg-secondary)]">
            <Layers className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
            <span>{t("studio.inheritedContext")}</span>
          </span>
        }
        badge={
          <span className="text-[11px] tabular-mono text-[var(--fg-muted)]">
            {all.length - resolved.suppressedCount}/{all.length} {t("studio.effective")}
            {resolved.suppressedCount > 0 ? t("studio.suppressedCount", { count: resolved.suppressedCount }) : ""}
          </span>
        }
      >
        <div className="flex flex-wrap gap-1.5 pt-1">
          {all.map((entry) => {
            const stripped = stripWeightFromRaw(entry.token.raw);
            const tr = translations.get(stripped);
            const issues = entry.suppressed ? [] : (diagnosticsByTokenId?.get(entry.token.id) ?? []);
            const hasError = issues.some((d) => d.severity === "error");
            const hasWarn = issues.some((d) => d.severity === "warning");
            const baseTip = t(entry.suppressed ? "studio.restoreInheritedTag" : "studio.muteInheritedTag", { source: entry.sourceLabel });
            const tip = issues.length > 0 ? `${baseTip}｜${issues.map((d) => d.message).join("；")}` : baseTip;
            return (
              <button
                key={`${entry.polarity}:${entry.token.id}`}
                type="button"
                data-token-id={entry.token.id}
                onClick={() => onToggleSuppress(entry.token.id)}
                title={tip}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition-all cursor-pointer",
                  entry.suppressed
                    ? "border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--fg-quaternary)] line-through"
                    : hasError
                      ? "border-[var(--geist-red)]/50 bg-[var(--geist-red-soft)] text-[var(--fg-primary)]"
                      : hasWarn
                        ? "border-[var(--geist-amber)]/50 bg-[var(--geist-amber-soft)] text-[var(--fg-primary)]"
                        : entry.polarity === "negative"
                          ? "border-[var(--geist-red)]/30 bg-[var(--geist-red-soft)] text-[var(--fg-primary)]"
                          : "border-[var(--border-hairline)] bg-[var(--bg-elevated)] text-[var(--fg-primary)] hover:border-[var(--border-strong)]",
                  highlightedTokenId === entry.token.id &&
                    "ring-2 ring-amber-400 ring-offset-2 ring-offset-[var(--bg-surface)]",
                )}
              >
                <span className="text-[10px] text-[var(--fg-muted)]">{entry.sourceLabel}</span>
                <span className="font-mono">{entry.token.redacted ? "•••" : entry.token.raw}</span>
                {tr && !entry.token.redacted ? (
                  <span className="text-[10px] text-[var(--fg-muted)]">{tr}</span>
                ) : null}
                {entry.suppressed ? (
                  <EyeOff className="h-3 w-3 text-[var(--fg-quaternary)]" />
                ) : (
                  <Eye className="h-3 w-3 text-[var(--fg-muted)]" />
                )}
              </button>
            );
          })}
        </div>
      </Disclosure>
    </div>
  );
}
