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
  formatTokenSourceLabel,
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

  const groups: Array<{
    readonly key: string;
    readonly layer: string;
    readonly polarity: string;
    readonly sourceLabel: string;
    readonly entries: ResolvedTokenEntry[];
  }> = [];
  const groupByKey = new Map<string, (typeof groups)[number]>();
  for (const entry of entries) {
    const key = `${entry.polarity}:${entry.layer}:${entry.sourceLabel}`;
    let group = groupByKey.get(key);
    if (!group) {
      group = {
        key,
        layer: entry.layer,
        polarity: entry.polarity,
        sourceLabel: formatTokenSourceLabel(entry.sourceLabel, t),
        entries: [],
      };
      groupByKey.set(key, group);
      groups.push(group);
    }
    group.entries.push(entry);
  }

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
        <div className="studio-inherited-groups">
          {groups.map((group) => (
            <div key={group.key} className="studio-inherited-group">
              <div className="studio-inherited-group__head">
                <Badge
                  variant={group.layer === "preset" ? "outline" : "blue"}
                  className="studio-provenance-pill"
                >
                  {formatProvenanceLayer(group.layer, t)}
                </Badge>
                <span className="studio-inherited-group__label">{group.sourceLabel}</span>
                {group.layer === "preset" && group.polarity === "negative" ? (
                  <span className="studio-inherited-group__polarity">
                    {t("studio.negativeShort")}
                  </span>
                ) : null}
                <span className="studio-inherited-group__rule" aria-hidden="true" />
              </div>
              <div className="studio-inherited-card__tokens">
                {group.entries.map((entry) => {
                  const norm = canonicalTagName(entry.token.raw);
                  const dictEntry = translations.get(norm);
                  const isNsfw = Boolean(entry.token.redacted || dictEntry?.redacted);
                  const isRedacted = isNsfw && policy !== "show";
                  const issues = entry.suppressed
                    ? []
                    : (diagnosticsByTokenId.get(entry.token.id) ?? []);
                  const hasError = issues.some((d) => d.severity === "error");
                  const hasWarn = issues.some((d) => d.severity === "warning");
                  const baseActionTip = entry.suppressed
                    ? t("studio.restoreInheritedTag", { source: group.sourceLabel })
                    : t("studio.muteInheritedTag", { source: group.sourceLabel });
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
            </div>
          ))}
        </div>
      </Disclosure>
    </div>
  );
}
