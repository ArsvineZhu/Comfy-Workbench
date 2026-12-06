import { useState } from "react";
import * as Collapsible from "@radix-ui/react-collapsible";
import { ChevronDown, ChevronUp, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/platform";
import type { CompiledSceneOutput } from "@/studio/document/compile";
import { useI18n } from "@/i18n";

interface CompiledPreviewDrawerProps {
  compiled: CompiledSceneOutput;
  onNotify: (msg: string) => void;
}

export function CompiledPreviewDrawer({ compiled, onNotify }: CompiledPreviewDrawerProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  return (
    <Collapsible.Root open={expanded} onOpenChange={setExpanded} className="flex flex-col-reverse overflow-hidden bg-[var(--bg-surface)]">
      <div className="studio-footer-row flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] px-3.5 py-2">
        <div className="flex items-center gap-2 text-xs">
          <span className="studio-compiled-title font-medium text-[var(--fg-secondary)]">{t("studio.compiledOutput")}</span>
          <span className="rounded-md bg-[var(--geist-green-soft)] px-2 py-0.5 text-[11px] tabular-mono text-[var(--geist-green)]">
            {t("studio.positiveShort")} {compiled.positive.length} {t("studio.characters")}
          </span>
          <span className="rounded-md bg-[var(--geist-red-soft)] px-2 py-0.5 text-[11px] tabular-mono text-[var(--geist-red)]">
            {t("studio.negativeShort")} {compiled.negative.length} {t("studio.characters")}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            className="studio-copy-action"
            aria-label={t("studio.copyPositive")}
            title={t("studio.copyPositive")}
            onClick={() => {
              void copyText(compiled.positive);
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
            aria-label={t("studio.copyNegative")}
            title={t("studio.copyNegative")}
            onClick={() => {
              void copyText(compiled.negative);
              onNotify(t("studio.copiedNegative"));
            }}
          >
            <Copy className="h-3.5 w-3.5" />
            <span className="studio-copy-action__label">{t("studio.copyNegative")}</span>
          </Button>
          <Collapsible.Trigger asChild>
            <Button size="md" variant="secondary" className="studio-footer-toggle"
              aria-label={expanded ? t("studio.hideOriginal") : t("studio.viewOriginal")}
              title={expanded ? t("studio.hideOriginal") : t("studio.viewOriginal")}>
              {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
              <span className="studio-footer-toggle__label">{expanded ? t("studio.hideOriginal") : t("studio.viewOriginal")}</span>
            </Button>
          </Collapsible.Trigger>
        </div>
      </div>

      <Collapsible.Content className="motion-collapse">
        <div className="max-h-[min(32dvh,18rem)] space-y-2.5 overflow-y-auto overscroll-contain border-t border-[var(--border-hairline)] bg-[var(--bg-elevated)]/60 p-3.5">
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
              {t("studio.positivePrompt")}
            </div>
            <pre className="whitespace-pre-wrap break-words rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2.5 text-[11px] font-mono leading-relaxed text-[var(--fg-primary)]">
              {compiled.displayPositive || t("studio.emptyText")}
            </pre>
          </div>
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
              {t("studio.negativePrompt")}
            </div>
            <pre className="whitespace-pre-wrap break-words rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2.5 text-[11px] font-mono leading-relaxed text-[var(--fg-secondary)]">
              {compiled.displayNegative || t("studio.emptyText")}
            </pre>
          </div>
        </div>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}
