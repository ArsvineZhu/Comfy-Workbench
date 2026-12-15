import { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Copy, Loader2 } from "lucide-react";
import type { PreviewCompileOutput } from "@comfy-workbench/protocol";
import { Badge, Button, copyToClipboard } from "../../../ui";
import { formatProvenanceLayer, useStudioText } from "../model/studioText";

export interface CompiledPromptFooterProps {
  readonly compiled: PreviewCompileOutput;
  readonly compiling: boolean;
  readonly compileError: string | null;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

export function CompiledPromptFooter({
  compiled,
  compiling,
  compileError,
  onNotify,
}: CompiledPromptFooterProps): React.JSX.Element {
  const { t } = useStudioText();
  const [expanded, setExpanded] = useState(false);
  const layerCounts = useMemo(() => {
    let preset = 0;
    let shared = 0;
    let scene = 0;
    for (const entry of compiled.positiveTokens) {
      if (!entry.token.enabled || entry.suppressed) continue;
      if (entry.layer === "preset") preset += 1;
      else if (entry.layer === "shared") shared += 1;
      else scene += 1;
    }
    return { preset, shared, scene };
  }, [compiled.positiveTokens]);

  return (
    <div className="studio-compiled-drawer studio-compiled-footer">
      {expanded ? (
        <div className="studio-compiled-drawer__panel">
          {compileError ? (
            <div role="alert" className="studio-compiled-drawer__error">
              {compileError}
            </div>
          ) : null}
          <div className="studio-compiled-drawer__layers">
            <Badge variant="outline">
              {formatProvenanceLayer("preset", t)}: {layerCounts.preset}
            </Badge>
            <Badge variant="blue">
              {formatProvenanceLayer("shared", t)}: {layerCounts.shared}
            </Badge>
            <Badge variant="green">
              {formatProvenanceLayer("scene", t)}: {layerCounts.scene}
            </Badge>
          </div>
          <div className="studio-compiled-drawer__block">
            <div className="studio-compiled-drawer__label">{t("studio.positivePrompt")}</div>
            <pre data-testid="compiled-display-positive" className="studio-compiled-drawer__pre">
              {compiled.displayPositive || t("studio.emptyText")}
            </pre>
          </div>
          <div className="studio-compiled-drawer__block">
            <div className="studio-compiled-drawer__label">{t("studio.negativePrompt")}</div>
            <pre
              data-testid="compiled-display-negative"
              className="studio-compiled-drawer__pre studio-compiled-drawer__pre--muted"
            >
              {compiled.displayNegative || t("studio.emptyText")}
            </pre>
          </div>
        </div>
      ) : null}
      <div className="studio-compiled-drawer__bar studio-footer-row">
        <div className="studio-compiled-drawer__stats">
          <span className="studio-compiled-drawer__heading studio-compiled-title">
            {t("studio.compiledOutput")}
          </span>
          {compiling ? <Loader2 className="h-3 w-3 animate-spin text-[var(--fg-muted)]" /> : null}
          <Badge variant="green" className="font-mono">
            {t("studio.positiveShort")} {compiled.positive.length} {t("studio.characters")}
          </Badge>
          <Badge variant="red" className="font-mono">
            {t("studio.negativeShort")} {compiled.negative.length} {t("studio.characters")}
          </Badge>
        </div>
        <div className="studio-compiled-drawer__actions">
          <Button
            size="sm"
            variant="ghost"
            className="studio-copy-action"
            title={t("studio.copyPositive")}
            aria-label={t("studio.copyPositive")}
            onClick={() => {
              void copyToClipboard(compiled.positive);
              onNotify(t("studio.copiedPositive"));
            }}
          >
            <Copy className="h-3.5 w-3.5" />
            <span className="studio-copy-action__label">{t("studio.copyPositive")}</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="studio-copy-action"
            title={t("studio.copyNegative")}
            aria-label={t("studio.copyNegative")}
            onClick={() => {
              void copyToClipboard(compiled.negative);
              onNotify(t("studio.copiedNegative"));
            }}
          >
            <Copy className="h-3.5 w-3.5" />
            <span className="studio-copy-action__label">{t("studio.copyNegative")}</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="studio-footer-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronUp className="h-3.5 w-3.5" />
            )}
            <span className="studio-footer-toggle__label">
              {expanded ? t("studio.hideOriginal") : t("studio.viewOriginal")}
            </span>
          </Button>
        </div>
      </div>
    </div>
  );
}
