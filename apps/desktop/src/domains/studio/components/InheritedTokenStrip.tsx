import { Eye, EyeOff, Layers } from "lucide-react";
import type { LintDiagnostic, LintRule, ResolvedTokenEntry, TagEntry } from "@comfy-workbench/protocol";
import { Badge, Disclosure, cn } from "../../../ui";
import { canonicalTagName } from "../model/studioDocument";
import { formatDiagnosticDescription, formatProvenanceLayer, useStudioText } from "../model/studioText";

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
  const { tr } = useStudioText();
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
            <span>{tr("studio.inheritedContext", "Inherited tags from preset and collection")}</span>
          </span>
        }
        badge={
          <span className="studio-inherited-card__badge">
            <span>
              {effectiveCount}/{entries.length}{" "}
              {tr("studio.effective", "active")}
            </span>
            {suppressedCount > 0 ? (
              <span>{tr("studio.suppressedCount", " · {count} muted", { count: suppressedCount })}</span>
            ) : null}
          </span>
        }
      >
        <div className="studio-inherited-card__tokens">
          {entries.map((entry) => {
            const norm = canonicalTagName(entry.token.raw);
            const dictEntry = translations.get(norm);
            const isRedacted = Boolean(entry.token.redacted || dictEntry?.redacted);
            const issues = entry.suppressed
              ? []
              : diagnosticsByTokenId.get(entry.token.id) ?? [];
            const hasError = issues.some((d) => d.severity === "error");
            const hasWarn = issues.some((d) => d.severity === "warning");
            const baseActionTip = entry.suppressed
              ? tr("studio.restoreInheritedTag", "{source} · Click to restore in this scene", { source: entry.sourceLabel })
              : tr("studio.muteInheritedTag", "{source} · Click to mute in this scene", { source: entry.sourceLabel });
            const fullTip =
              issues.length > 0
                ? `${baseActionTip} | ${issues
                    .map((d) => formatDiagnosticDescription(d, rulesById, tr))
                    .join(" ; ")}`
                : baseActionTip;

            return (
              <button
                key={`${entry.polarity}:${entry.layer}:${entry.token.id}`}
                type="button"
                data-token-id={entry.token.id}
                data-token-layer={entry.layer}
                data-token-suppressed={entry.suppressed ? "true" : "false"}
                onClick={() => onToggleSuppress(entry.token.id)}
                title={fullTip}
                className={cn(
                  "studio-inherited-chip",
                  entry.suppressed && "studio-inherited-chip--suppressed",
                  !entry.suppressed && hasError && "studio-inherited-chip--error",
                  !entry.suppressed && !hasError && hasWarn && "studio-inherited-chip--warning",
                  !entry.suppressed &&
                    !hasError &&
                    !hasWarn &&
                    entry.polarity === "negative" &&
                    "studio-inherited-chip--negative",
                  highlightedTokenId === entry.token.id && "studio-token-chip--highlighted",
                )}
              >
                <Badge variant={entry.layer === "preset" ? "outline" : "blue"} className="studio-provenance-pill">
                  {formatProvenanceLayer(entry.layer, tr)}
                </Badge>
                <span className="studio-inherited-chip__source">{entry.sourceLabel}</span>
                <span className="studio-inherited-chip__raw">{isRedacted ? "•••" : entry.token.raw}</span>
                {dictEntry?.zh && !isRedacted ? (
                  <span className="studio-inherited-chip__zh">{dictEntry.zh}</span>
                ) : null}
                {entry.suppressed ? (
                  <EyeOff className="h-3 w-3 shrink-0 opacity-65" />
                ) : (
                  <Eye className="h-3 w-3 shrink-0 opacity-65" />)}</button>
            );
          })}
        </div>
      </Disclosure>
    </div>
  );
}
