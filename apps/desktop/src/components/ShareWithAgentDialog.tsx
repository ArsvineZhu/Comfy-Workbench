import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AccessLevel, AgentCapability, MediaPolicy, ResourceKind } from "@comfy-workbench/protocol";
import { Copy, Plus } from "lucide-react";
import { agentKeys, agentQueries } from "@/api/agentQueries";
import { notifyApiError, workbenchApi } from "@/api/http";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SegmentedControl, type SegmentedOption } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { NotifyErrorMeta } from "@/hooks/useBackendRuntime";
import { type MessageKey, useI18n } from "@/i18n";
import { accessLevelLabel, mediaPolicyLabel, resourceKindLabel } from "@/lib/agentLabels";
import { copyText } from "@/lib/platform";
import "@/styles/components/ShareWithAgentDialog.css";

type TtlPreset = "15m" | "1h" | "24h" | "never";

interface ShareWithAgentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  resourceKind: ResourceKind;
  resourceId: string;
  resourceLabel: string;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string, meta?: NotifyErrorMeta) => void;
}

function defaultCapsForKind(kind: ResourceKind): AgentCapability[] {
  switch (kind) {
    case "collection":
    case "scene":
      return ["metaRead", "sceneRead", "scenePropose"];
    case "run":
      return ["metaRead", "runRead"];
    case "asset":
      return ["metaRead", "assetRead"];
    case "loraProject":
      return ["metaRead", "loraRead", "loraWrite"];
  }
}

function computeExpiresAt(ttl: TtlPreset): string | undefined {
  const now = Date.now();
  if (ttl === "15m") return new Date(now + 15 * 60_000).toISOString();
  if (ttl === "1h") return new Date(now + 60 * 60_000).toISOString();
  if (ttl === "24h") return new Date(now + 24 * 60 * 60_000).toISOString();
  return undefined;
}

export function ShareWithAgentDialog({
  open,
  onOpenChange,
  resourceKind,
  resourceId,
  resourceLabel,
  onNotify,
}: ShareWithAgentDialogProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [selectedTokenId, setSelectedTokenId] = useState("");
  const [newTokenName, setNewTokenName] = useState("");
  const [mintedSecret, setMintedSecret] = useState<string | null>(null);
  const [accessLevel, setAccessLevel] = useState<AccessLevel>("read");
  const [mediaPolicy, setMediaPolicy] = useState<MediaPolicy>("metadataOnly");
  const [ttl, setTtl] = useState<TtlPreset>("1h");

  const tokensQuery = useQuery({ ...agentQueries.tokens(), enabled: open });
  const grantsQuery = useQuery({ ...agentQueries.grants(), enabled: open });
  const activeTokens = (tokensQuery.data ?? []).filter((tok) => !tok.revokedAt);
  const effectiveTokenId = selectedTokenId || activeTokens[0]?.id || "";
  const resourceGrants = (grantsQuery.data ?? []).filter(
    (g) => g.resourceKind === resourceKind && g.resourceId === resourceId,
  );
  const existingGrant = resourceGrants.find((g) => g.tokenId === effectiveTokenId);
  const lastSyncedKeyRef = useRef("");

  useEffect(() => {
    if (!open) {
      lastSyncedKeyRef.current = "";
      return;
    }
    const syncKey = `${effectiveTokenId}:${existingGrant?.id ?? "none"}`;
    if (syncKey === lastSyncedKeyRef.current) {
      return;
    }
    lastSyncedKeyRef.current = syncKey;
    if (existingGrant) {
      setAccessLevel(existingGrant.accessLevel);
      setMediaPolicy(existingGrant.mediaPolicy);
    }
  }, [effectiveTokenId, existingGrant, open]);

  const showError = (err: unknown) => notifyApiError(onNotify, t, err);

  const mintMutation = useMutation({
    mutationFn: (name: string) =>
      workbenchApi.auth.mintToken({
        name,
        capabilities: defaultCapsForKind(resourceKind),
      }),
    onSuccess: (res) => {
      setSelectedTokenId(res.summary.id);
      setNewTokenName("");
      setMintedSecret(res.token);
      void queryClient.invalidateQueries({ queryKey: agentKeys.tokens });
    },
    onError: showError,
  });

  const grantMutation = useMutation({
    mutationFn: () =>
      workbenchApi.auth.createGrant({
        tokenId: effectiveTokenId,
        resourceKind,
        resourceId,
        accessLevel,
        mediaPolicy,
        expiresAt: computeExpiresAt(ttl),
      }),
    onSuccess: () => {
      const wasExisting = Boolean(existingGrant);
      void queryClient.invalidateQueries({ queryKey: agentKeys.grants() });
      onNotify(t(wasExisting ? "agent.grantUpdated" : "agent.grantCreated"));
    },
    onError: showError,
  });

  const revokeMutation = useMutation({
    mutationFn: (grantId: string) => workbenchApi.auth.revokeGrant(grantId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: agentKeys.grants() });
      onNotify(t("agent.revokedGrant"));
    },
    onError: showError,
  });

  const accessOptions: SegmentedOption<AccessLevel>[] = [
    { value: "read", label: t("agent.access.read") },
    { value: "propose", label: t("agent.access.propose") },
    { value: "run", label: t("agent.access.run") },
  ];

  const mediaOptions: SegmentedOption<MediaPolicy>[] = [
    { value: "metadataOnly", label: t("agent.media.metadataOnly") },
    { value: "safeImagesOnly", label: t("agent.media.safeImagesOnly") },
    { value: "includeNsfw", label: t("agent.media.includeNsfw") },
  ];

  const ttlOptions: SegmentedOption<TtlPreset>[] = [
    { value: "15m", label: t("agent.ttl.15m") },
    { value: "1h", label: t("agent.ttl.1h") },
    { value: "24h", label: t("agent.ttl.24h") },
    { value: "never", label: t("agent.ttl.never") },
  ];

  const mediaHintKey = `agent.mediaHint.${mediaPolicy}` as MessageKey;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setMintedSecret(null);
        onOpenChange(next);
      }}
    >
      <DialogContent className="share-agent-dialog" aria-describedby={undefined}>
        <DialogTitle>{t("agent.shareTitle")}</DialogTitle>

        <div className="share-agent-dialog__resource">
          <span className="share-agent-dialog__resource-kind">{resourceKindLabel(t, resourceKind)}</span>
          <span>{resourceLabel}</span>
        </div>

        <div className="share-agent-dialog__field">
          <label className="share-agent-dialog__label">{t("agent.selectToken")}</label>
          {activeTokens.length > 0 ? (
            <Select value={effectiveTokenId} onValueChange={setSelectedTokenId}>
              <SelectTrigger>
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
          ) : (
            <p className="share-agent-dialog__hint">{t("agent.noActiveTokens")}</p>
          )}

          <div className="share-agent-dialog__inline-create">
            <Input
              value={newTokenName}
              onChange={(e) => setNewTokenName(e.target.value)}
              placeholder={t("agent.newTokenPlaceholder")}
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={!newTokenName.trim() || mintMutation.isPending}
              onClick={() => mintMutation.mutate(newTokenName.trim())}
            >
              <Plus className="h-3.5 w-3.5" />
              {t("agent.createTokenInline")}
            </Button>
          </div>

          {mintedSecret ? (
            <div className="share-agent-dialog__secret-box">
              <span>{t("agent.tokenCreatedCopy")}</span>
              <div className="share-agent-dialog__secret-row">
                <code className="share-agent-dialog__secret-code">{mintedSecret}</code>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("common.copy")}
                  onClick={() => {
                    void copyText(mintedSecret);
                    onNotify(t("common.copied"));
                  }}
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          ) : null}
        </div>

        <div className="share-agent-dialog__field">
          <span className="share-agent-dialog__label">{t("agent.accessLevel")}</span>
          <SegmentedControl
            kind="selection"
            size="sm"
            value={accessLevel}
            onValueChange={setAccessLevel}
            options={accessOptions}
            aria-label={t("agent.accessLevel")}
          />
        </div>

        <div className="share-agent-dialog__field">
          <span className="share-agent-dialog__label">{t("agent.mediaPolicy")}</span>
          <SegmentedControl
            kind="selection"
            size="sm"
            value={mediaPolicy}
            onValueChange={setMediaPolicy}
            options={mediaOptions}
            aria-label={t("agent.mediaPolicy")}
          />
          <p className="share-agent-dialog__hint">{t(mediaHintKey)}</p>
        </div>

        <div className="share-agent-dialog__field">
          <span className="share-agent-dialog__label">{t("agent.ttl")}</span>
          <SegmentedControl
            kind="selection"
            size="sm"
            value={ttl}
            onValueChange={setTtl}
            options={ttlOptions}
            aria-label={t("agent.ttl")}
          />
        </div>

        {existingGrant ? <p className="share-agent-dialog__hint">{t("agent.grantExistsHint")}</p> : null}

        {resourceGrants.length > 0 ? (
          <div className="share-agent-dialog__grants">
            <span className="share-agent-dialog__label">{t("agent.existingGrants")}</span>
            {resourceGrants.map((grant) => {
              const tokenName =
                activeTokens.find((tok) => tok.id === grant.tokenId)?.name ?? grant.tokenId;
              return (
                <div key={grant.id} className="share-agent-dialog__grant-row">
                  <span>
                    {tokenName} ({accessLevelLabel(t, grant.accessLevel)} · {mediaPolicyLabel(t, grant.mediaPolicy)})
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={revokeMutation.isPending}
                    onClick={() => revokeMutation.mutate(grant.id)}
                  >
                    {t("agent.revoke")}
                  </Button>
                </div>
              );
            })}
          </div>
        ) : null}

        <div className="share-agent-dialog__footer">
          <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common.close")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={!effectiveTokenId || grantMutation.isPending}
            onClick={() => grantMutation.mutate()}
          >
            {t(existingGrant ? "agent.grantUpdate" : "agent.grantSubmit")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
