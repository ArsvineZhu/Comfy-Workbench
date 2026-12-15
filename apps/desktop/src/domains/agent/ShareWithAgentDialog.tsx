import { useMemo, useState } from "react";
import type { ResourceKind, ResourceRef, TokenView } from "@comfy-workbench/protocol";
import { Plus, Share2, Trash2 } from "lucide-react";
import { useI18n, type MessageKey } from "@/infra/i18n";
import { useOpMutation, useOpQuery } from "@/infra/query";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ErrorCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/ui";

const EMPTY_TOKENS: readonly TokenView[] = [];

const RESOURCE_KIND_KEYS: Readonly<Record<ResourceKind, MessageKey>> = {
  asset: "agent.resource.asset",
  collection: "agent.resource.collection",
  dictionary: "agent.resource.dictionary",
  loraProject: "agent.resource.loraProject",
  model: "agent.resource.model",
  run: "agent.resource.run",
};

export interface ShareWithAgentDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly resource: ResourceRef | null;
  readonly resourceLabel?: string;
  readonly onMintTokenRequested?: () => void;
}

export function ShareWithAgentDialog({
  open,
  onOpenChange,
  resource,
  resourceLabel,
  onMintTokenRequested,
}: ShareWithAgentDialogProps) {
  const { t } = useI18n();
  const tokensQuery = useOpQuery("token.list", {}, { enabled: open });
  const allTokens = tokensQuery.data ?? EMPTY_TOKENS;
  const activeTokens = useMemo(() => allTokens.filter((tok) => !tok.revokedAt), [allTokens]);
  const [selectedTokenId, setSelectedTokenId] = useState<string>("");
  const chosenId = selectedTokenId || activeTokens[0]?.id || "";

  const addResMut = useOpMutation("token.resource.add", { invalidateDomains: ["auth"] });
  const removeResMut = useOpMutation("token.resource.remove", { invalidateDomains: ["auth"] });

  const tokensWithAccess = useMemo(
    () =>
      !resource
        ? []
        : activeTokens.filter((tok) =>
            tok.resources.some((r) => r.kind === resource.kind && r.id === resource.id),
          ),
    [activeTokens, resource],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <Share2 className="h-4 w-4 text-[var(--fg-secondary)]" />
            <DialogTitle>{t("agent.shareTitle")}</DialogTitle>
          </div>
        </DialogHeader>
        {addResMut.error ? <ErrorCard error={addResMut.error} className="mt-2" /> : null}
        {removeResMut.error ? <ErrorCard error={removeResMut.error} className="mt-2" /> : null}

        {resource ? (
          <div className="mt-3 space-y-3 text-xs">
            <div className="flex items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 py-2">
              <span className="truncate font-medium">{resourceLabel || resource.id}</span>
              <Badge variant="outline">{t(RESOURCE_KIND_KEYS[resource.kind])}</Badge>
            </div>

            {activeTokens.length === 0 ? (
              <div className="space-y-2 rounded-lg border border-[var(--border-hairline)] p-3 text-center">
                <p className="text-[var(--fg-muted)]">{t("agent.noActiveTokens")}</p>
                {onMintTokenRequested ? (
                  <Button size="sm" variant="primary" onClick={onMintTokenRequested}>
                    <Plus className="h-3.5 w-3.5" />
                    <span>{t("agent.createTokenInline")}</span>
                  </Button>
                ) : null}
              </div>
            ) : (
              <div className="flex items-end gap-2">
                <div className="flex-1 space-y-1">
                  <span className="text-[var(--fg-secondary)]">{t("agent.selectToken")}</span>
                  <Select value={chosenId} onValueChange={setSelectedTokenId}>
                    <SelectTrigger aria-label={t("agent.selectToken")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {activeTokens.map((tok) => (
                        <SelectItem key={tok.id} value={tok.id}>
                          {tok.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={addResMut.isPending || !chosenId}
                  onClick={() =>
                    addResMut.mutate({
                      tokenId: chosenId,
                      kind: resource.kind,
                      id: resource.id,
                    })
                  }
                >
                  {t("agent.grantSubmit")}
                </Button>
              </div>
            )}

            <div className="space-y-1.5">
              <span className="font-medium text-[var(--fg-secondary)]">
                {t("agent.existingGrants")}
              </span>
              {tokensWithAccess.length === 0 ? (
                <p className="text-[var(--fg-muted)]">{t("agent.grantsEmpty")}</p>
              ) : (
                <ul className="space-y-1">
                  {tokensWithAccess.map((tok) => (
                    <li
                      key={tok.id}
                      className="flex items-center justify-between rounded-lg border border-[var(--border-hairline)] px-2.5 py-1.5"
                    >
                      <span className="font-medium">{tok.name}</span>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={`${t("agent.revoke")} ${tok.name}`}
                        disabled={removeResMut.isPending}
                        onClick={() =>
                          removeResMut.mutate({
                            tokenId: tok.id,
                            kind: resource.kind,
                            id: resource.id,
                          })
                        }
                      >
                        <Trash2 className="h-3.5 w-3.5 text-[var(--geist-red)]" />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <DialogFooter>
              <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
                {t("common.close")}
              </Button>
            </DialogFooter>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
