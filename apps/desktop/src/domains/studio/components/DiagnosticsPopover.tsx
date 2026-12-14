import { useState } from "react";
import {
  AlertTriangle, CheckCircle2, ChevronDown, Crosshair, EyeOff, Info, PlusCircle, ShieldAlert,
  SlidersHorizontal,
} from "lucide-react";
import type { LintDiagnostic, LintRule, ResolvedTokenEntry, TagEntry } from "@comfy-workbench/protocol";
import { Badge, Button, Popover, PopoverContent, PopoverTrigger, Switch, cn } from "../../../ui";
import { canonicalTagName, formatWeightedTag, parseTagWeight } from "../model/studioDocument";
import { formatDiagnosticDescription, formatProvenanceLayer, useStudioText } from "../model/studioText";

export interface DiagnosticsPopoverProps {
  readonly diagnostics: readonly LintDiagnostic[];
  readonly tokenEntriesById: ReadonlyMap<string, ResolvedTokenEntry>;
  readonly translations: ReadonlyMap<string, TagEntry>;
  readonly rulesById: ReadonlyMap<string, LintRule>;
  readonly lintEnabled: boolean;
  readonly onToggleLint: (enabled: boolean) => void;
  readonly onLocateToken: (entry: ResolvedTokenEntry) => void;
  readonly onSuppressOrDisableToken: (entry: ResolvedTokenEntry) => void;
  readonly onAcceptSuggestion: (tokenId: string, nextRaw: string) => void;
  readonly onWhitelistTag: (tag: string) => void;
  readonly onOpenRulesModal: () => void;
}

function resolveDiagnosticEntries(
  tokenIds: readonly string[] | undefined,
  tokenEntriesById: ReadonlyMap<string, ResolvedTokenEntry>,
): ResolvedTokenEntry[] {
  if (!tokenIds || tokenIds.length === 0) return [];
  const seen = new Set<string>();
  const list: ResolvedTokenEntry[] = [];
  for (const tid of tokenIds) {
    const entry = tokenEntriesById.get(tid);
    if (!entry || seen.has(entry.token.id)) continue;
    seen.add(entry.token.id);
    list.push(entry);
  }
  return list;
}

export function DiagnosticsPopover({
  diagnostics,
  tokenEntriesById,
  translations,
  rulesById,
  lintEnabled,
  onToggleLint,
  onLocateToken,
  onSuppressOrDisableToken,
  onAcceptSuggestion,
  onWhitelistTag,
  onOpenRulesModal,
}: DiagnosticsPopoverProps): React.JSX.Element {
  const { tr } = useStudioText();
  const [open, setOpen] = useState(false);
  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;
  const badgeLabel =
    errorCount > 0
      ? tr("studio.diagnosticErrors", "{count} issues", { count: diagnostics.length, })
      : warningCount > 0
        ? tr("studio.diagnosticWarnings", "{count} conflicts", { count: warningCount, })
        : diagnostics.length > 0
          ? tr("studio.diagnosticCount", "{count} diagnostics", { count: diagnostics.length, })
          : tr("studio.noConflicts", "No conflicts");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-diagnostics-count={diagnostics.length}
          title={tr("studio.diagnosticsHint", "View and resolve prompt diagnostics")}
          className={cn(
            "studio-diag-trigger",
            errorCount > 0 && "studio-diag-trigger--error",
            errorCount === 0 && warningCount > 0 && "studio-diag-trigger--warning",
            errorCount === 0 &&
              warningCount === 0 &&
              diagnostics.length > 0 &&
              "studio-diag-trigger--info",
          )}
        >
          {errorCount > 0 ? (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          ) : warningCount > 0 ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          ) : diagnostics.length > 0 ? (
            <Info className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--geist-green)]" />
          )}
          <span>{badgeLabel}</span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-75" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="studio-diag-popover">
        <div className="studio-diag-popover__header">
          <span className="studio-diag-popover__title">
            {tr("studio.diagnostics", "Diagnostics and conflicts")}
          </span>
          <span className="studio-diag-popover__count">
            {diagnostics.length === 0
              ? tr("studio.noIssues", "No issues")
              : tr("studio.diagnosticCount", "{count} diagnostics", { count: diagnostics.length, })}
          </span>
        </div>
        <div className="studio-diag-popover__toolbar">
          <div className="studio-diag-popover__toggle">
            <Switch
              checked={lintEnabled}
              onCheckedChange={onToggleLint}
              aria-label={tr("studio.enableChecks", "Check for semantic conflicts and unknown tags")}
            />
            <span>{tr("studio.enableChecks", "Check for semantic conflicts and unknown tags")}</span>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setOpen(false);
              onOpenRulesModal();
            }}
          >
            <SlidersHorizontal className="h-3 w-3" />
            <span>{tr("studio.editRules", "Edit check rules")}</span>
          </Button>
        </div>
        {diagnostics.length === 0 ? (
          <div className="studio-diag-popover__empty">
            {tr("studio.checksPassed", "This scene passed the prompt syntax and semantic checks.")}
          </div>
        ) : (
          <div className="studio-diag-popover__list">
            {diagnostics.map((diag) => {
              const entries = resolveDiagnosticEntries(diag.tokenIds, tokenEntriesById);
              const description = formatDiagnosticDescription(diag, rulesById, tr);
              const isUnknownTag = diag.kind === "unknownTag" || diag.code === "UNKNOWN_TAG";

              return (
                <div
                  key={diag.id}
                  data-diagnostic-code={diag.code}
                  className={cn(
                    "studio-diag-item",
                    diag.severity === "error" && "studio-diag-item--error",
                    diag.severity === "warning" && "studio-diag-item--warning",
                  )}
                >
                  <div className="studio-diag-item__message">{description}</div>
                  {entries.length > 0 ? (
                    <div className="studio-diag-item__tokens">
                      <span className="studio-diag-item__label">{tr("studio.relatedTags", "Related tags")}</span>
                      {entries.map((entry) => {
                        const norm = canonicalTagName(entry.token.raw);
                        const dict = translations.get(norm);
                        const isRedacted = Boolean(entry.token.redacted || dict?.redacted);
                        const parsed = parseTagWeight(entry.token.raw);
                        const displayTag = isRedacted
                          ? "•••"
                          : diag.kind === "syntax"
                            ? entry.token.raw
                            : parsed.text;
                        const quickFixLabel =
                          entry.layer === "scene"
                            ? tr("studio.disableDiagnosticTag", "Disable this tag")
                            : tr("studio.muteDiagnosticTag", "Mute this inherited tag in this scene");

                        return (
                          <div key={entry.token.id} className="studio-diag-token-pill">
                            <button
                              type="button"
                              onClick={() => {
                                onLocateToken(entry);
                                setOpen(false);
                              }}
                              title={tr("studio.locateTag", "Locate this tag")}
                              className="studio-diag-token-pill__locate"
                            >
                              <Crosshair className="h-3 w-3 shrink-0 text-[var(--geist-blue)]" />
                              <span className="font-mono font-medium">{displayTag}</span>
                              {dict?.zh && !isRedacted ? (
                                <span className="studio-diag-token-pill__zh">{dict.zh}</span>
                              ) : null}
                              <Badge variant="outline" className="studio-provenance-pill">
                                {formatProvenanceLayer(entry.layer, tr)}
                              </Badge>
                            </button>
                            <button
                              type="button"
                              onClick={() => onSuppressOrDisableToken(entry)}
                              title={quickFixLabel}
                              aria-label={`${quickFixLabel}: ${displayTag}`}
                              className="studio-diag-token-pill__suppress"
                            >
                              <EyeOff className="h-3 w-3" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : diag.tags.length > 0 ? (
                    <div className="studio-diag-item__tokens">
                      {diag.tags.map((tag) => (
                        <Badge key={tag} variant="outline" className="font-mono">{tag}</Badge>
                      ))}
                    </div>
                  ) : null}
                  {isUnknownTag ? (
                    <div className="studio-diag-item__quickfixes">
                      {(diag.suggestions ?? []).slice(0, 3).map((suggestion) => {
                        const targetId = diag.tokenIds?.[0];
                        const targetEntry = targetId ? tokenEntriesById.get(targetId) : undefined;
                        const preservedWeight = targetEntry
                          ? parseTagWeight(targetEntry.token.raw).weight
                          : null;
                        const replacementText = suggestion.replace(/_/g, " ");
                        const finalRaw = formatWeightedTag(replacementText, preservedWeight);

                        return (
                          <button
                            key={suggestion}
                            type="button"
                            disabled={!targetId}
                            onClick={() => {
                              if (targetId && finalRaw) onAcceptSuggestion(targetId, finalRaw);
                            }}
                            className="studio-quickfix-btn studio-quickfix-btn--suggest"
                          >
                            <span>
                              {tr("studio.replaceWith", "Replace with")}{" "}
                              {replacementText}
                            </span>
                          </button>
                        );
                      })}
                      {diag.tags[0] ? (
                        <button
                          type="button"
                          onClick={() => onWhitelistTag(diag.tags[0] ?? "")}
                          className="studio-quickfix-btn"
                        >
                          <PlusCircle className="h-3 w-3" />
                          <span>{tr("studio.allowlistTag", "Add to allowlist")}</span>
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
