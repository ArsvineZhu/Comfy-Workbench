import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AgentCapability } from "@comfy-workbench/protocol";
import { Check, Copy, KeyRound } from "lucide-react";
import { agentKeys } from "@/api/agentQueries";
import { formatErrorNotice, resolveBackendUrl, workbenchApi } from "@/api/http";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";
import {
  AGENT_CAPABILITY_GROUPS,
  AGENT_ROLE_PRESETS,
  type AgentRolePresetId,
  capabilityDesc,
  capabilityLabel,
} from "@/lib/agentLabels";
import { copyText } from "@/lib/platform";
import "./AgentMintTokenDialog.css";

interface AgentMintTokenDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

const DEFAULT_PRESET: AgentRolePresetId = "collaborator";

function resolvePresetCapabilities(presetId: AgentRolePresetId): Set<AgentCapability> {
  const found = AGENT_ROLE_PRESETS.find((p) => p.id === presetId);
  return new Set(found?.capabilities ?? ["metaRead", "sceneRead", "scenePropose", "runRead"]);
}

export function AgentMintTokenDialog({
  open,
  onOpenChange,
  onNotify,
}: AgentMintTokenDialogProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [presetId, setPresetId] = useState<AgentRolePresetId | "custom">(DEFAULT_PRESET);
  const [selectedCaps, setSelectedCaps] = useState<Set<AgentCapability>>(() =>
    resolvePresetCapabilities(DEFAULT_PRESET),
  );
  const [mintedSecret, setMintedSecret] = useState<string | null>(null);

  const resetForm = () => {
    setName("");
    setPresetId(DEFAULT_PRESET);
    setSelectedCaps(resolvePresetCapabilities(DEFAULT_PRESET));
    setMintedSecret(null);
  };

  const mintMutation = useMutation({
    mutationFn: () =>
      workbenchApi.auth.mintToken({
        name: name.trim(),
        capabilities: Array.from(selectedCaps),
      }),
    onSuccess: (res) => {
      setMintedSecret(res.token);
      void queryClient.invalidateQueries({ queryKey: agentKeys.tokens });
    },
    onError: (err) => {
      const notice = formatErrorNotice(err);
      onNotify(notice.message, "error", notice.detail);
    },
  });

  const selectPreset = (id: AgentRolePresetId) => {
    setPresetId(id);
    setSelectedCaps(resolvePresetCapabilities(id));
  };

  const toggleCap = (cap: AgentCapability) => {
    setPresetId("custom");
    setSelectedCaps((prev) => {
      const next = new Set(prev);
      if (next.has(cap)) {
        next.delete(cap);
      } else {
        next.add(cap);
      }
      return next;
    });
  };

  const resolvedMcp = resolveBackendUrl("/mcp");
  const mcpHttpUrl = resolvedMcp.startsWith("http")
    ? resolvedMcp
    : `${typeof window !== "undefined" ? window.location.origin : ""}${resolvedMcp}`;
  const mcpStdioCmd = `workbench mcp --agent-token ${mintedSecret ?? "<agent-token>"}`;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          resetForm();
        }
        onOpenChange(next);
      }}
    >
      <DialogContent className="agent-mint-dialog" aria-describedby={undefined}>
        <DialogTitle className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-[var(--geist-blue)]" />
          <span>{t("agent.prefs.mintTitle")}</span>
        </DialogTitle>

        {mintedSecret ? (
          <div className="agent-mint-dialog__minted">
            <div className="agent-mint-dialog__secret-box">
              <span className="agent-mint-dialog__secret-hint">{t("agent.prefs.copyOnceHint")}</span>
              <div className="agent-mint-dialog__code-row">
                <code className="agent-mint-dialog__code">{mintedSecret}</code>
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

            <div className="agent-mint-dialog__field">
              <span className="agent-mint-dialog__label">{t("agent.prefs.stdioCmd")}</span>
              <div className="agent-mint-dialog__code-row">
                <code className="agent-mint-dialog__code">{mcpStdioCmd}</code>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("common.copy")}
                  onClick={() => {
                    void copyText(mcpStdioCmd);
                    onNotify(t("common.copied"));
                  }}
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            <div className="agent-mint-dialog__field">
              <span className="agent-mint-dialog__label">{t("agent.prefs.httpUrl")}</span>
              <div className="agent-mint-dialog__code-row">
                <code className="agent-mint-dialog__code">{mcpHttpUrl}</code>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("common.copy")}
                  onClick={() => {
                    void copyText(mcpHttpUrl);
                    onNotify(t("common.copied"));
                  }}
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            <div className="agent-mint-dialog__footer">
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  resetForm();
                  onOpenChange(false);
                }}
              >
                {t("agent.prefs.dismissToken")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="agent-mint-dialog__form">
            <div className="agent-mint-dialog__field">
              <label className="agent-mint-dialog__label">{t("agent.prefs.tokenName")}</label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("agent.newTokenPlaceholder")}
                aria-label={t("agent.prefs.tokenName")}
              />
            </div>

            <div className="agent-mint-dialog__field">
              <span className="agent-mint-dialog__label">{t("agent.prefs.mintPresetLabel")}</span>
              <div className="agent-mint-dialog__presets">
                {AGENT_ROLE_PRESETS.map((preset) => {
                  const selected = presetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-pressed={selected}
                      className="agent-mint-dialog__preset"
                      data-selected={selected}
                      onClick={() => selectPreset(preset.id)}
                    >
                      <div className="agent-mint-dialog__preset-head">
                        <span>{t(preset.labelKey)}</span>
                        {selected ? <Check className="h-3.5 w-3.5 text-[var(--geist-blue)]" /> : null}
                      </div>
                      <span className="agent-mint-dialog__preset-desc">{t(preset.descKey)}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <Disclosure
              defaultOpen={false}
              title={t("agent.prefs.customCapsToggle")}
              badge={
                <span className="text-[11px] text-[var(--fg-muted)]">
                  {t("agent.prefs.selectedCapsCount", { count: selectedCaps.size })}
                </span>
              }
              className="agent-mint-dialog__disclosure"
            >
              <div className="agent-mint-dialog__groups">
                {AGENT_CAPABILITY_GROUPS.map((group) => (
                  <div key={group.id} className="agent-mint-dialog__group">
                    <div className="agent-mint-dialog__group-title">{t(group.labelKey)}</div>
                    <div className="agent-mint-dialog__cap-grid">
                      {group.capabilities.map((cap) => {
                        const checked = selectedCaps.has(cap);
                        return (
                          <button
                            key={cap}
                            type="button"
                            role="checkbox"
                            aria-checked={checked}
                            className="agent-mint-dialog__cap"
                            data-selected={checked}
                            onClick={() => toggleCap(cap)}
                          >
                            <span className="agent-mint-dialog__cap-check" aria-hidden="true">
                              {checked ? <Check className="h-3 w-3" strokeWidth={2.5} /> : null}
                            </span>
                            <span className="agent-mint-dialog__cap-text">
                              <span className="agent-mint-dialog__cap-name">{capabilityLabel(t, cap)}</span>
                              <span className="agent-mint-dialog__cap-desc">{capabilityDesc(t, cap)}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </Disclosure>

            <div className="agent-mint-dialog__footer">
              <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
                {t("common.cancel")}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={!name.trim() || selectedCaps.size === 0 || mintMutation.isPending}
                onClick={() => mintMutation.mutate()}
              >
                <KeyRound className="h-3.5 w-3.5" />
                {t("agent.prefs.mintButton")}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
