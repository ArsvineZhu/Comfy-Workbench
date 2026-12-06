import { useEffect, useState } from "react";
import { Shirt, Trash2 } from "lucide-react";
import { SegmentedControl, type SegmentedOption } from "@/components/ui/segmented-control";
import { cn } from "@/lib/utils";
import type { SceneOverride, WardrobeMode } from "@/studio/contracts/document";
import type { PromptDiagnosticItem } from "@/studio/document/conflicts";
import { createToken, tokensFromRaw } from "@/studio/document/model";
import { stripWeightFromRaw } from "@/studio/document/raw";
import type { TagCandidate } from "@/studio/integrations/keyword/keywordTypes";
import { QuickAddInput } from "./QuickAddInput";
import { useI18n } from "@/i18n";

interface WardrobeOverrideBarProps {
  override: SceneOverride;
  translations: ReadonlyMap<string, string | null>;
  diagnosticsByTokenId?: ReadonlyMap<string, PromptDiagnosticItem[]>;
  highlightedTokenId?: string | null;
  onChange: (next: SceneOverride) => void;
  onDropToken?: () => void;
}

export function WardrobeOverrideBar({
  override,
  translations,
  diagnosticsByTokenId,
  highlightedTokenId,
  onChange,
  onDropToken,
}: WardrobeOverrideBarProps) {
  const { t } = useI18n();
  const modeOptions: SegmentedOption<WardrobeMode>[] = [
    { value: "inherit", label: t("studio.inheritMode") },
    { value: "patch", label: t("studio.patchMode") },
    { value: "replace", label: t("studio.replaceMode") },
  ];
  const [dropOver, setDropOver] = useState(false);
  const canDrop = Boolean(onDropToken);
  useEffect(() => {
    if (!canDrop) setDropOver(false);
  }, [canDrop]);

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
    <div
      className={cn(
        "rounded-xl border bg-[var(--bg-surface)] p-3.5 shadow-[var(--shadow-card)] space-y-2.5",
        canDrop ? "border-dashed border-[var(--geist-blue)]/65" : "border-[var(--border-hairline)]",
        dropOver && canDrop && "bg-[var(--geist-blue-soft)] ring-1 ring-[var(--geist-blue)]",
      )}
      onDragOver={(event) => {
        if (!canDrop) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDropOver(true);
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setDropOver(false);
        }
      }}
      onDrop={(event) => {
        if (!onDropToken) return;
        event.preventDefault();
        setDropOver(false);
        onDropToken();
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--fg-primary)]">
          <Shirt className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
          <span>{t("studio.wardrobeLayer")}</span>
        </div>
        <SegmentedControl
          size="sm"
          value={override.wardrobeMode}
          onValueChange={(wardrobeMode) => onChange({ ...override, wardrobeMode })}
          options={modeOptions}
          aria-label={t("studio.wardrobeMode")}
        />
      </div>

      {override.wardrobeMode === "inherit" ? (
        <div className="text-[11px] text-[var(--fg-muted)]">
          {canDrop ? t("studio.dropWardrobe") : t("studio.inheritWardrobeHint")}
        </div>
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
                    aria-label={t("studio.removeWardrobeTag")}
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
            placeholder={override.wardrobeMode === "replace" ? t("studio.replaceWardrobeInput") : t("studio.appendWardrobeInput")}
            onAddRaw={addTokens}
          />
        </div>
      )}
    </div>
  );
}
