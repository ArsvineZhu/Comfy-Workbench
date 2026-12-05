import { Shirt, Trash2 } from "lucide-react";
import { SegmentedControl, type SegmentedOption } from "@/components/ui/segmented-control";
import { cn } from "@/lib/utils";
import type { SceneOverride, WardrobeMode } from "@/studio/contracts/document";
import type { PromptDiagnosticItem } from "@/studio/document/conflicts";
import { createToken, tokensFromRaw } from "@/studio/document/model";
import { stripWeightFromRaw } from "@/studio/document/raw";
import type { TagCandidate } from "@/studio/integrations/keyword/keywordTypes";
import { QuickAddInput } from "./QuickAddInput";

interface WardrobeOverrideBarProps {
  override: SceneOverride;
  translations: ReadonlyMap<string, string | null>;
  diagnosticsByTokenId?: ReadonlyMap<string, PromptDiagnosticItem[]>;
  highlightedTokenId?: string | null;
  onChange: (next: SceneOverride) => void;
}

const MODE_OPTIONS: SegmentedOption<WardrobeMode>[] = [
  { value: "inherit", label: "继承常驻" },
  { value: "patch", label: "追加修饰" },
  { value: "replace", label: "场景替换" },
];

export function WardrobeOverrideBar({
  override,
  translations,
  diagnosticsByTokenId,
  highlightedTokenId,
  onChange,
}: WardrobeOverrideBarProps) {
  const addTokens = (raw: string, fromSearch?: TagCandidate) => {
    const additions = fromSearch
      ? [createToken(raw, { kind: "search", provider: "keyword", query: raw })]
      : tokensFromRaw(raw, { kind: "manual" });
    if (additions.length === 0) {
      return;
    }
    onChange({
      ...override,
      wardrobeTokens: [...override.wardrobeTokens, ...additions],
    });
  };

  return (
    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)] space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--fg-primary)]">
          <Shirt className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
          <span>场景服装层</span>
        </div>
        <SegmentedControl
          size="sm"
          value={override.wardrobeMode}
          onValueChange={(wardrobeMode) => onChange({ ...override, wardrobeMode })}
          options={MODE_OPTIONS}
          aria-label="场景服装继承模式"
        />
      </div>

      {override.wardrobeMode === "inherit" ? (
        <div className="text-[11px] text-[var(--fg-muted)]">当前直接沿用合集常驻服装词条。</div>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1.5">
            {override.wardrobeTokens.map((token) => {
              const tr = translations.get(stripWeightFromRaw(token.raw));
              const issues = diagnosticsByTokenId?.get(token.id) ?? [];
              const hasError = issues.some((d) => d.severity === "error");
              const hasWarn = issues.some((d) => d.severity === "warning");
              return (
                <div
                  key={token.id}
                  data-token-id={token.id}
                  title={issues.length > 0 ? issues.map((d) => d.message).join("；") : undefined}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition-shadow",
                    !token.enabled
                      ? "border-[var(--border-hairline)] bg-[var(--bg-elevated)] opacity-55 line-through"
                      : hasError
                        ? "border-[var(--geist-red)]/50 bg-[var(--geist-red-soft)]"
                        : hasWarn
                          ? "border-[var(--geist-amber)]/50 bg-[var(--geist-amber-soft)]"
                          : "border-[var(--border-hairline)] bg-[var(--bg-elevated)]",
                    highlightedTokenId === token.id &&
                      "ring-2 ring-amber-400 ring-offset-2 ring-offset-[var(--bg-surface)]",
                  )}
                >
                  <button
                    type="button"
                    onClick={() =>
                      onChange({
                        ...override,
                        wardrobeTokens: override.wardrobeTokens.map((t) =>
                          t.id === token.id ? { ...t, enabled: !t.enabled } : t,
                        ),
                      })
                    }
                    className="font-mono text-[var(--fg-primary)] cursor-pointer"
                  >
                    {token.raw}
                  </button>
                  {tr ? <span className="text-[10px] text-[var(--fg-muted)]">{tr}</span> : null}
                  <button
                    type="button"
                    aria-label="移除服装词条"
                    onClick={() =>
                      onChange({
                        ...override,
                        wardrobeTokens: override.wardrobeTokens.filter((t) => t.id !== token.id),
                      })
                    }
                    className="text-[var(--fg-muted)] hover:text-[var(--geist-red)] cursor-pointer"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>
          <QuickAddInput
            placeholder={override.wardrobeMode === "replace" ? "输入替换服装词条…" : "输入追加服装词条…"}
            onAddRaw={addTokens}
          />
        </div>
      )}
    </div>
  );
}
