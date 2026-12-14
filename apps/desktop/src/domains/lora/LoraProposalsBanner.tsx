import { useState } from "react";
import type { ProposalDiff, ProposalView } from "@comfy-workbench/protocol";
import { Check, Eye, Sparkles, X } from "lucide-react";
import { callOp } from "../../infra/ipc";
import { useI18n } from "../../infra/i18n";
import { Badge, Button } from "../../ui";
import { tx } from "./loraTypes";

interface LoraProposalsBannerProps {
  readonly projectName: string;
  readonly proposals: readonly ProposalView[];
  readonly busy: boolean;
  readonly onMergeProposal: (id: string) => Promise<void>;
  readonly onCloseProposal: (id: string) => Promise<void>;
}

export function LoraProposalsBanner({
  projectName,
  proposals,
  busy,
  onMergeProposal,
  onCloseProposal,
}: LoraProposalsBannerProps): React.JSX.Element | null {
  const { locale, t } = useI18n();
  const [diffsById, setDiffsById] = useState<Record<string, ProposalDiff>>({});
  const [loadingDiffId, setLoadingDiffId] = useState<string | null>(null);

  const openForProject = proposals.filter(
    (p) =>
      p.status === "open" &&
      p.resource.kind === "loraProject" &&
      p.resource.id === projectName,
  );

  if (openForProject.length === 0) {
    return null;
  }

  const handleLoadDiff = async (proposalId: string) => {
    if (diffsById[proposalId]) {
      setDiffsById((prev) => {
        const copy = { ...prev };
        delete copy[proposalId];
        return copy;
      });
      return;
    }
    setLoadingDiffId(proposalId);
    try {
      const diff = await callOp("proposal.diff", { id: proposalId });
      setDiffsById((prev) => ({ ...prev, [proposalId]: diff }));
    } finally {
      setLoadingDiffId(null);
    }
  };

  return (
    <section className="lora-proposals-banner" data-testid="lora-proposals-banner">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold">
          <Sparkles className="h-4 w-4 text-[var(--geist-blue)]" />
          <span>{t("agent.proposalsCount", { count: openForProject.length })}</span>
          <Badge variant="blue">loraProject:{projectName}</Badge>
        </div>
        {openForProject.length > 1 ? (
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => {
                void (async () => {
                  for (const item of openForProject) {
                    await onMergeProposal(item.id);
                  }
                })();
              }}
            >
              <Check className="h-3.5 w-3.5" />
              <span>{tx(locale, "全部合并", "Merge All")}</span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                void (async () => {
                  for (const item of openForProject) {
                    await onCloseProposal(item.id);
                  }
                })();
              }}
            >
              <X className="h-3.5 w-3.5" />
              <span>{tx(locale, "全部关闭", "Close All")}</span>
            </Button>
          </div>
        ) : null}
      </div>
      <div className="space-y-2">
        {openForProject.map((prop) => {
          const diff = diffsById[prop.id];
          return (
            <div
              key={prop.id}
              className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 text-xs space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">#{prop.number}</Badge>
                  <strong>{prop.title || prop.op}</strong>
                  {prop.tokenName ? (
                    <span className="text-[var(--fg-muted)]">by {prop.tokenName}</span>
                  ) : null}
                  <span className="text-[var(--fg-secondary)]">{prop.summary}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={loadingDiffId === prop.id}
                    onClick={() => void handleLoadDiff(prop.id)}
                  >
                    <Eye className="h-3 w-3" />
                    <span>{tx(locale, "差异", "Diff")}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void onCloseProposal(prop.id)}
                  >
                    <X className="h-3 w-3" />
                    <span>{tx(locale, "关闭", "Close")}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => void onMergeProposal(prop.id)}
                  >
                    <Check className="h-3 w-3" />
                    <span>{tx(locale, "合并提案", "Merge")}</span>
                  </Button>
                </div>
              </div>
              {diff ? (
                <div className="space-y-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2 font-mono text-[11px]">
                  {diff.hasConflict ? (
                    <Badge variant="red">{tx(locale, "基线版本冲突", "Revision Conflict")}</Badge>
                  ) : null}
                  {diff.entries.map((entry, idx) => (
                    <div key={`${entry.field}-${idx}`} className="space-y-0.5">
                      <div className="font-semibold text-[var(--fg-secondary)]">{entry.field}</div>
                      <div className="text-[var(--geist-red)]">- {entry.before || "(empty)"}</div>
                      <div className="text-[var(--geist-green)]">+ {entry.after || "(empty)"}</div>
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
