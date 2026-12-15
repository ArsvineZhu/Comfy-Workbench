import { useState } from "react";
import { Bot, Check, ChevronDown, ChevronRight, GitMerge, X } from "lucide-react";
import type { ProposalView } from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import { useOpQuery } from "../../infra/query";
import { Badge, Button } from "../../ui";

export interface LoraProposalsBannerProps {
  readonly proposals: readonly ProposalView[];
  readonly busy: boolean;
  readonly onMerge: (id: string) => Promise<void>;
  readonly onClose: (id: string) => Promise<void>;
  readonly onMergeAll: (ids: string[]) => Promise<void>;
  readonly onCloseAll: (ids: string[]) => Promise<void>;
}

export function LoraProposalsBanner({
  proposals,
  busy,
  onMerge,
  onClose,
  onMergeAll,
  onCloseAll,
}: LoraProposalsBannerProps) {
  const { t } = useI18n();
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const diffQuery = useOpQuery(
    "proposal.diff",
    { id: expandedId ?? "" },
    { enabled: Boolean(expandedId) },
  );

  if (proposals.length === 0) return null;

  const allIds = proposals.map((p) => p.id);

  return (
    <section className="lora-proposals" data-testid="lora-proposals-banner">
      <div className="lora-proposals__head">
        <div className="flex items-center gap-2 text-xs font-semibold">
          <Bot className="h-4 w-4 text-[var(--geist-blue)]" />
          <span>{t("agent.proposalsCount", { count: proposals.length })}</span>
        </div>
        <div className="flex items-center gap-1.5">
          {proposals.length > 1 ? (
            <>
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => void onMergeAll(allIds)}
              >
                <GitMerge className="h-3.5 w-3.5" />
                <span>{t("lora.propMergeAll")}</span>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void onCloseAll(allIds)}
              >
                <X className="h-3.5 w-3.5" />
                <span>{t("lora.propCloseAll")}</span>
              </Button>
            </>
          ) : null}
        </div>
      </div>

      <div className="space-y-1.5">
        {proposals.map((prop) => {
          const isOpen = expandedId === prop.id;
          return (
            <div key={prop.id} className="lora-proposals__item text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="blue">#{prop.number}</Badge>
                  <span className="font-semibold">{prop.title}</span>
                  <span className="text-[var(--fg-muted)]">· {prop.tokenName}</span>
                  <Badge variant="outline">{prop.op}</Badge>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setExpandedId(isOpen ? null : prop.id)}
                  >
                    {isOpen ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    <span>{t("lora.propDiff")}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void onClose(prop.id)}
                  >
                    <X className="h-3.5 w-3.5" />
                    <span>{t("lora.propClose")}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => void onMerge(prop.id)}
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>{t("lora.propMerge")}</span>
                  </Button>
                </div>
              </div>
              {prop.summary ? (
                <p className="text-[11px] text-[var(--fg-secondary)]">{prop.summary}</p>
              ) : null}
              {isOpen && diffQuery.data ? (
                <div className="mt-1 space-y-1 rounded bg-[var(--bg-surface)] p-2 font-mono text-[11px]">
                  <div className="text-[var(--fg-secondary)]">{diffQuery.data.summary}</div>
                  {diffQuery.data.entries.map((entry, idx) => (
                    <div key={`${idx}-${entry.field}`} className="flex flex-wrap gap-2">
                      <span className="text-[var(--fg-muted)]">{entry.field}:</span>
                      <span className="text-[var(--geist-blue)]">
                        {JSON.stringify(entry.after)}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
