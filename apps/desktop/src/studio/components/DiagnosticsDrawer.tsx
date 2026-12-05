import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Crosshair,
  EyeOff,
  Info,
  PlusCircle,
  ShieldAlert,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { PromptDiagnosticItem } from "@/studio/document/conflicts";
import type { ResolvedTokenEntry } from "@/studio/document/inheritance";
import { stripWeightFromRaw } from "@/studio/document/raw";

interface DiagnosticsPanelProps {
  diagnostics: PromptDiagnosticItem[];
  tokenEntriesById: ReadonlyMap<string, ResolvedTokenEntry>;
  translations: ReadonlyMap<string, string | null>;
  lintEnabled: boolean;
  onToggleLint: (enabled: boolean) => void;
  onLocateToken: (entry: ResolvedTokenEntry) => void;
  onDisableToken: (entry: ResolvedTokenEntry) => void;
  onWhitelistTag: (tag: string) => void;
  onApplySuggestion: (tokenId: string, suggestion: string) => void;
  onOpenRulesModal: () => void;
}

function resolveEntries(
  tokenIds: readonly string[],
  tokenEntriesById: ReadonlyMap<string, ResolvedTokenEntry>,
): ResolvedTokenEntry[] {
  const seen = new Set<string>();
  const resolved: ResolvedTokenEntry[] = [];
  for (const tid of tokenIds) {
    const entry = tokenEntriesById.get(tid);
    if (!entry || seen.has(entry.token.id)) {
      continue;
    }
    seen.add(entry.token.id);
    resolved.push(entry);
  }
  return resolved;
}

function DiagnosticsPanelBody({
  diagnostics,
  tokenEntriesById,
  translations,
  lintEnabled,
  maxHeightClass,
  closePopover,
  onToggleLint,
  onLocateToken,
  onDisableToken,
  onWhitelistTag,
  onApplySuggestion,
  onOpenRulesModal,
}: DiagnosticsPanelProps & {
  maxHeightClass: string;
  closePopover?: () => void;
}) {
  return (
    <div className="space-y-2 pt-1">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <label className="inline-flex items-center gap-1.5 text-[var(--fg-secondary)] cursor-pointer">
          <input
            type="checkbox"
            checked={lintEnabled}
            onChange={(e) => onToggleLint(e.target.checked)}
            className="accent-[var(--geist-blue)]"
          />
          <span>启用语义冲突与未知词检查</span>
        </label>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            closePopover?.();
            onOpenRulesModal();
          }}
        >
          自定义检查规则
        </Button>
      </div>

      {diagnostics.length === 0 ? (
        <div className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-2 text-[11px] text-[var(--fg-muted)]">
          当前场景提示词语法与语义规则检查全部通过。
        </div>
      ) : (
        <div className={cn("space-y-2 overflow-y-auto pr-1", maxHeightClass)}>
          {diagnostics.map((item) => {
            const entries = resolveEntries(item.tokenIds, tokenEntriesById);
            return (
              <div
                key={item.id}
                className={cn(
                  "rounded-lg border px-2.5 py-2 text-[11px] space-y-1.5",
                  item.severity === "error"
                    ? "border-[var(--geist-red)]/40 bg-[var(--geist-red-soft)] text-[var(--fg-primary)]"
                    : item.severity === "warning"
                      ? "border-amber-500/45 bg-[var(--geist-amber-soft)] text-[var(--fg-primary)]"
                      : "border-[var(--border-hairline)] bg-[var(--bg-elevated)] text-[var(--fg-secondary)]",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="min-w-0 flex-1 font-medium leading-snug text-[var(--fg-primary)]">
                    {item.message}
                  </span>
                </div>

                {entries.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[10px] text-[var(--fg-muted)]">涉及词条</span>
                    {entries.map((entry) => {
                      const rawClean = stripWeightFromRaw(entry.token.raw);
                      const displayTag = entry.token.redacted
                        ? "•••"
                        : item.kind === "syntax"
                          ? entry.token.raw
                          : rawClean;
                      const tr = translations.get(rawClean);
                      const disableLabel =
                        entry.layer === "scene" ? "停用该词条" : "在此场景屏蔽该继承词条";
                      return (
                        <div
                          key={entry.token.id}
                          className="inline-flex items-stretch overflow-hidden rounded-md border border-[var(--border-strong)]/60 bg-[var(--bg-surface)]"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              onLocateToken(entry);
                              closePopover?.();
                            }}
                            title="点击定位到该词条"
                            className="inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] hover:bg-[var(--bg-elevated)] cursor-pointer"
                          >
                            <Crosshair className="h-3 w-3 shrink-0 text-[var(--geist-blue)]" />
                            <span className="font-mono font-medium text-[var(--fg-primary)]">
                              {displayTag}
                            </span>
                            {tr && !entry.token.redacted ? (
                              <span className="text-[10px] text-[var(--fg-muted)]">{tr}</span>
                            ) : null}
                            <span className="rounded bg-[var(--bg-elevated)] px-1 py-px text-[9px] text-[var(--fg-muted)]">
                              {entry.sourceLabel}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onDisableToken(entry)}
                            title={disableLabel}
                            aria-label={`${disableLabel} ${displayTag}`}
                            className="flex items-center border-l border-[var(--border-hairline)] px-1.5 text-[var(--fg-muted)] hover:bg-[var(--geist-amber-soft)] hover:text-[var(--geist-amber)] cursor-pointer"
                          >
                            <EyeOff className="h-3 w-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : item.tags.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[10px] text-[var(--fg-muted)]">涉及词条</span>
                    {item.tags.map((tag) => (
                      <span
                        key={tag}
                        className="rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--fg-primary)]"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                ) : null}

                {item.kind === "unknown-tag" ? (
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {(item.suggestions ?? []).slice(0, 2).map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => {
                          const targetId = item.tokenIds[0];
                          if (targetId) {
                            onApplySuggestion(targetId, s.replaceAll("_", " "));
                          }
                        }}
                        className="rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-mono text-[var(--geist-blue)] hover:border-[var(--geist-blue)] cursor-pointer"
                      >
                        替换为 {s}
                      </button>
                    ))}
                    {item.tags[0] ? (
                      <button
                        type="button"
                        onClick={() => onWhitelistTag(item.tags[0] ?? "")}
                        className="inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--fg-primary)] hover:border-[var(--border-strong)] cursor-pointer"
                      >
                        <PlusCircle className="h-3 w-3" />
                        加入白名单
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function DiagnosticsPopoverButton(props: DiagnosticsPanelProps) {
  const [open, setOpen] = useState(false);
  const { diagnostics } = props;
  const errCount = diagnostics.filter((d) => d.severity === "error").length;
  const warnCount = diagnostics.filter((d) => d.severity === "warning").length;

  const badgeText =
    errCount > 0
      ? `${diagnostics.length} 项异常`
      : warnCount > 0
        ? warnCount === diagnostics.length
          ? `${warnCount} 处冲突`
          : `${diagnostics.length} 条提醒`
        : diagnostics.length > 0
          ? `${diagnostics.length} 条提示`
          : "无冲突";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[11px] tabular-mono transition-all cursor-pointer shrink-0",
            errCount > 0
              ? "border-[var(--geist-red)] bg-[var(--geist-red)] text-white font-semibold shadow-sm hover:brightness-110"
              : warnCount > 0
                ? "border-amber-600/40 bg-amber-500 text-zinc-950 dark:border-amber-400/50 dark:bg-amber-400 dark:text-zinc-950 font-semibold shadow-sm hover:brightness-105"
                : diagnostics.length > 0
                  ? "border-[var(--geist-blue)]/50 bg-[var(--geist-blue-soft)] text-[var(--geist-blue)] font-medium hover:brightness-105"
                  : "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--fg-muted)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)]",
          )}
          title="点击查看或处理提示词诊断"
        >
          {errCount > 0 ? (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          ) : warnCount > 0 ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          ) : diagnostics.length > 0 ? (
            <Info className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--geist-green)]" />
          )}
          <span>{badgeText}</span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-75" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(92vw,460px)] p-3.5">
        <div className="mb-2 flex items-center justify-between border-b border-[var(--border-hairline)] pb-2">
          <span className="text-xs font-semibold text-[var(--fg-primary)]">诊断与冲突检查</span>
          <span className="text-[11px] tabular-mono text-[var(--fg-muted)]">
            {diagnostics.length === 0 ? "无异常" : `${diagnostics.length} 条提示`}
          </span>
        </div>
        <DiagnosticsPanelBody
          {...props}
          maxHeightClass="max-h-[55vh]"
          closePopover={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

export function DiagnosticsDrawer(props: DiagnosticsPanelProps) {
  const { diagnostics } = props;
  const errCount = diagnostics.filter((d) => d.severity === "error").length;
  const warnCount = diagnostics.filter((d) => d.severity === "warning").length;

  return (
    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-1.5 shadow-[var(--shadow-card)]">
      <Disclosure
        defaultOpen={diagnostics.length > 0 && (errCount > 0 || warnCount > 0)}
        title={
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--fg-primary)]">
            {errCount > 0 ? (
              <ShieldAlert className="h-3.5 w-3.5 text-[var(--geist-red)]" />
            ) : warnCount > 0 ? (
              <AlertTriangle className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5 text-[var(--geist-green)]" />
            )}
            <span>诊断与冲突检查</span>
          </span>
        }
        badge={
          <span className="text-[11px] tabular-mono text-[var(--fg-muted)]">
            {diagnostics.length === 0 ? "无异常" : `${diagnostics.length} 条提示`}
          </span>
        }
      >
        <DiagnosticsPanelBody {...props} maxHeightClass="max-h-60" />
      </Disclosure>
    </div>
  );
}
