import { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Copy, Loader2 } from "lucide-react";
import type { PreviewCompileOutput } from "@comfy-workbench/protocol";
import { Badge, Button } from "../../../ui";
import { copyToClipboardSafe, formatProvenanceLayer, useStudioText } from "../model/studioText";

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
  const { tr } = useStudioText();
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
    <div className="studio-compiled-drawer">
      {expanded ? (
        <div className="studio-compiled-drawer__panel">
          {compileError ?<div role="alert" className="studio-compiled-drawer__error">{compileError}</div> : null}
          <div className="studio-compiled-drawer__layers">
            <Badge variant="outline">{formatProvenanceLayer("preset", tr)}: {layerCounts.preset}</Badge>
            <Badge variant="blue">{formatProvenanceLayer("shared", tr)}: {layerCounts.shared}</Badge>
            <Badge variant="green">{formatProvenanceLayer("scene", tr)}: {layerCounts.scene}</Badge>
          </div>
          <div className="studio-compiled-drawer__block">
            <div className="studio-compiled-drawer__label">{tr("studio.positivePrompt", "Positive prompt")}</div>
            <pre data-testid="compiled-display-positive" className="studio-compiled-drawer__pre">
              {compiled.displayPositive || tr("studio.emptyText", "(empty)")}
            </pre>
          </div>
          <div className="studio-compiled-drawer__block">
            <div className="studio-compiled-drawer__label">{tr("studio.negativePrompt", "Negative prompt")}</div>
            <pre
              data-testid="compiled-display-negative"
              className="studio-compiled-drawer__pre studio-compiled-drawer__pre--muted"
            >
              {compiled.displayNegative || tr("studio.emptyText", "(empty)")}
            </pre>
          </div>
        </div>
      ) : null}
      <div className="studio-compiled-drawer__bar">
        <div className="studio-compiled-drawer__stats">
          <span className="studio-compiled-drawer__heading">{tr("studio.compiledOutput", "Compiled output")}</span>
          {compiling ?<Loader2 className="h-3 w-3 animate-spin text-[var(--fg-muted)]" /> : null}
          <Badge variant="green" className="font-mono">
            {tr("studio.positiveShort", "Positive")} {compiled.positive.length}{" "}
            {tr("studio.characters", "chars")}
          </Badge>
          <Badge variant="red" className="font-mono">
            {tr("studio.negativeShort", "Negative")} {compiled.negative.length}{" "}
            {tr("studio.characters", "chars")}
          </Badge>
        </div>
        <div className="studio-compiled-drawer__actions">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyToClipboardSafe(compiled.positive);
              onNotify(tr("studio.copiedPositive", "Copied positive prompt"));
            }}
          >
            <Copy className="h-3.5 w-3.5" />
            <span>{tr("studio.copyPositive", "Copy positive")}</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void copyToClipboardSafe(compiled.negative);
              onNotify(tr("studio.copiedNegative", "Copied negative prompt"));
            }}
          >
            <Copy className="h-3.5 w-3.5" />
            <span>{tr("studio.copyNegative", "Copy negative")}</span>
          </Button>
          <Button size="sm" variant="secondary" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
            {expanded ?<ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
            <span>
              {expanded
                ? tr("studio.hideOriginal", "Hide full prompt")
                : tr("studio.viewOriginal", "View full prompt")}
            </span>
          </Button>
        </div>
      </div>
    </div>
  );
}
