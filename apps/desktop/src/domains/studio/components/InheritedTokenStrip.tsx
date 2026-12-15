import { Eye, EyeOff, Layers } from "lucide-react";
import type {
  LintDiagnostic,
  LintRule,
  ResolvedTokenEntry,
  TagEntry,
} from "@comfy-workbench/protocol";
import { Badge, Disclosure, TagChip, useSafetyShield } from "../../../ui";
import { canonicalTagName } from "../../../infra/tagSyntax";
import {
  formatDiagnosticDescription,
  formatProvenanceLayer,
  useStudioText,
} from "../model/studioText";

export interface InheritedTokenStripProps {
  readonly entries: readonly ResolvedTokenEntry[];
  readonly suppressedCount: number;
  readonly translations: ReadonlyMap<string, TagEntry>;
  readonly diagnosticsByTokenId: ReadonlyMap<string, readonly LintDiagnostic[]>;
  readonly rulesById: ReadonlyMap<string, LintRule>;
  readonly highlightedTokenId: string | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onToggleSuppress: (tokenId: string) => void;
}

export function InheritedTokenStrip({
  entries,
  suppressedCount,
  translations,
  diagnosticsByTokenId,
  rulesById,
  highlightedTokenId,
  open,
  onOpenChange,
  onToggleSuppress,
}: InheritedTokenStripProps): React.JSX.Element | null {
  const { t } = useStudioText();
  const { policy } = useSafetyShield();
  if (entries.length === 0) return null;
  const effectiveCount = entries.length - suppressedCount;

  return (
    <div className="studio-inherited-card">
      <Disclosure
        open={open}
        onOpenChange={onOpenChange}
        title={
          <span className="studio-inherited-card__title">
            <Layers className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
            <span>{t("studio.inheritedContext")}</span>
          </span>
        }
        badge={
          <span className="studio-inherited-card__badge">
            <span>
              {effectiveCount}/{entries.length} {t("studio.effective")}
            </span>
            {suppressedCount > 0 ? (
              <span>{t("studio.suppressedCount", { count: suppressedCount })}</span>
            ) : null}
          </span>
        }
      >
        <div className="studio-inherited-card__tokens">
          {entries.map((entry) => {
            const norm = canonicalTagName(entry.token.raw);
            const dictEntry = translations.get(norm);
            const isNsfw = Boolean(entry.token.redacted || dictEntry?.redacted);
            const isRedacted = isNsfw && policy !== "show";
            const issues = entry.suppressed ? [] : (diagnosticsByTokenId.get(entry.token.id) ?? []);
            const hasError = issues.some((d) => d.severity === "error");
            const hasWarn = issues.some((d) => d.severity === "warning");
            const baseActionTip = entry.suppressed
              ? t("studio.restoreInheritedTag", { source: entry.sourceLabel })
              : t("studio.muteInheritedTag", { source: entry.sourceLabel });
            const fullTip =
              issues.length > 0
                ? `${baseActionTip} | ${issues
                    .map((d) => formatDiagnosticDescription(d, rulesById, t))
                    .join(" ; ")}`
                : baseActionTip;

            return (
              <TagChip
                key={`${entry.polarity}:${entry.layer}:${entry.token.id}`}
                data-token-id={entry.token.id}
                data-token-layer={entry.layer}
                data-token-suppressed={entry.suppressed ? "true" : "false"}
                onClick={() => onToggleSuppress(entry.token.id)}
                title={fullTip}
                label={entry.token.raw}
                zh={dictEntry?.zh}
                nsfw={isNsfw}
                redacted={isRedacted}
                diagnostic={
                  !entry.suppressed
                    ? hasError
                      ? "error"
                      : hasWarn
                        ? "warning"
                        : undefined
                    : undefined
                }
                tone={entry.polarity === "negative" ? "negative" : "default"}
                muted={entry.suppressed}
                highlighted={highlightedTokenId === entry.token.id}
                leading={
                  <>
                    <Badge
                      variant={entry.layer === "preset" ? "outline" : "blue"}
                      className="studio-provenance-pill"
                    >
                      {formatProvenanceLayer(entry.layer, t)}
                    </Badge>
                    <span className="studio-inherited-chip__source">{entry.sourceLabel}</span>
                  </>
                }
                trailing={
                  entry.suppressed ? (
                    <EyeOff className="h-3 w-3 shrink-0 opacity-65" />
                  ) : (
                    <Eye className="h-3 w-3 shrink-0 opacity-65" />
                  )
                }
              />
            );
          })}
        </div>
      </Disclosure>
    </div>
  );
}
