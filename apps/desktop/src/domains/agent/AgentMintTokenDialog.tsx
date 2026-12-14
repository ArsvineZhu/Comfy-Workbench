import { useEffect, useState } from "react";
import type {
  GrantSpec, ImageLevel, MintedTokenView, PermissionArea, PermissionLevel, ResourceScope, TokenView,
} from "@comfy-workbench/protocol";
import { Check, Copy, KeyRound, RefreshCw } from "lucide-react";
import { useI18n } from "@/infra/i18n";
import { useOpMutation } from "@/infra/query";
import {
  Badge, Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
  ErrorCard, Input, SegmentedControl, Select, SelectContent, SelectItem,
  SelectTrigger, SelectValue, copyToClipboard,
} from "@/ui";
import "@/styles/domains/agent.css";

export interface AgentMintTokenDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly editToken?: TokenView | null;
}

type RolePreset = "reviewer" | "collaborator" | "operator";
const ALL_AREAS: readonly PermissionArea[] = ["studio", "runs", "assets", "lora", "compute", "models", "settings"];

function presetPermissions(preset: RolePreset): Partial<Record<PermissionArea, PermissionLevel>> {
  if (preset === "reviewer") {
    return { studio: "read", runs: "read", assets: "read", lora: "read", compute: "read", models: "read", settings: "none" };
  }
  if (preset === "collaborator") {
    return { studio: "write", runs: "read", assets: "write", lora: "write", compute: "read", models: "read", settings: "none" };
  }
  return { studio: "write", runs: "write", assets: "write", lora: "write", compute: "write", models: "read", settings: "none" };
}

export function AgentMintTokenDialog({ open, onOpenChange, editToken = null }: AgentMintTokenDialogProps) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [preset, setPreset] = useState<RolePreset>("collaborator");
  const [scope, setScope] = useState<ResourceScope>("selected");
  const [images, setImages] = useState<ImageLevel>("safeImages");
  const [expiresIn, setExpiresIn] = useState<string>("24h");
  const [permissions, setPermissions] = useState<Partial<Record<PermissionArea, PermissionLevel>>>(() => presetPermissions("collaborator"));
  const [minted, setMinted] = useState<MintedTokenView | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMinted(null);
    setCopied(false);
    if (editToken) {
      setName(editToken.name);
      setNote(editToken.note);
      setScope(editToken.scope);
      setImages(editToken.images);
      setPermissions(editToken.permissions);
    } else {
      setName("");
      setNote("");
      setPreset("collaborator");
      setScope("selected");
      setImages("safeImages");
      setExpiresIn("24h");
      setPermissions(presetPermissions("collaborator"));
    }
  }, [editToken, open]);

  const createMut = useOpMutation("token.create", { invalidateDomains: ["auth"], onSuccess: setMinted });
  const editMut = useOpMutation("token.edit", { invalidateDomains: ["auth"], onSuccess: () => onOpenChange(false) });
  const regenMut = useOpMutation("token.regenerate", { invalidateDomains: ["auth"], onSuccess: setMinted });

  const handleSubmit = () => {
    const trimmedName = name.trim();
    if (!trimmedName) return;
    const ttl = expiresIn === "never" ? undefined : expiresIn;
    if (editToken) {
      editMut.mutate({ id: editToken.id, name: trimmedName, note: note.trim(), scope, images, permissions, expiresIn: ttl });
      return;
    }
    const grant: GrantSpec = { ownerLevel: false, scope, permissions, images, resources: [] };
    createMut.mutate({ name: trimmedName, note: note.trim() || undefined, grant, expiresIn: ttl });
  };

  const handleCopyPlaintext = async () => {
    if (minted && (await copyToClipboard(minted.plaintext))) setCopied(true);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-[var(--fg-secondary)]" />
            <DialogTitle>{editToken ? t("agent.tokenEditTitle") : t("agent.prefs.mintTitle")}</DialogTitle>
          </div>
        </DialogHeader>
        {createMut.error ? <ErrorCard error={createMut.error} className="mt-2" /> : null}
        {editMut.error ? <ErrorCard error={editMut.error} className="mt-2" /> : null}
        {regenMut.error ? <ErrorCard error={regenMut.error} className="mt-2" /> : null}

        {minted ? (
          <div className="mt-3 space-y-3" data-testid="minted-token-view">
            <p className="text-xs text-[var(--geist-amber)]">{t("agent.prefs.copyOnceHint")}</p>
            <div className="ui-code-row">
              <code className="ui-code-box" data-testid="minted-token-plaintext">{minted.plaintext}</code>
              <Button size="sm" variant="primary" onClick={() => void handleCopyPlaintext()}>
                {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{t(copied ? "common.copied" : "common.copy")}</span>
              </Button>
            </div>
            <DialogFooter>
              <Button size="sm" variant="secondary" onClick={() => onOpenChange(false)}>{t("agent.prefs.dismissToken")}</Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="mt-3 space-y-3 text-xs">
            <label className="block space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("agent.prefs.tokenName")}</span>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("agent.newTokenPlaceholder")} aria-label={t("agent.prefs.tokenName")} />
            </label>
            {!editToken ? (
              <div className="space-y-1">
                <span className="text-[var(--fg-secondary)]">{t("agent.prefs.mintPresetLabel")}</span>
                <div>
                  <SegmentedControl size="sm" kind="selection" value={preset} onValueChange={(next) => { setPreset(next); setPermissions(presetPermissions(next)); }} options={[
                    { value: "reviewer", label: t("agent.preset.reviewer.label") },
                    { value: "collaborator", label: t("agent.preset.collaborator.label") },
                    { value: "operator", label: t("agent.preset.operator.label") },
                  ]} />
                </div>
              </div>
            ) : null}

            <div className="grid gap-2.5 sm:grid-cols-3">
              <div className="space-y-1">
                <span className="text-[var(--fg-secondary)]">{t("agent.mediaPolicy")}</span>
                <Select value={images} onValueChange={(v) => setImages(v as ImageLevel)}>
                  <SelectTrigger aria-label={t("agent.mediaPolicy")}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="metadataOnly">{t("agent.media.metadataOnly")}</SelectItem>
                    <SelectItem value="safeImages">{t("agent.media.safeImagesOnly")}</SelectItem>
                    <SelectItem value="allImages">{t("agent.media.includeNsfw")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <span className="text-[var(--fg-secondary)]">Scope</span>
                <Select value={scope} onValueChange={(v) => setScope(v as ResourceScope)}>
                  <SelectTrigger aria-label="Scope"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="selected">selected</SelectItem>
                    <SelectItem value="all">all</SelectItem>
                    <SelectItem value="metadataOnly">metadataOnly</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <span className="text-[var(--fg-secondary)]">{t("agent.ttl")}</span>
                <Select value={expiresIn} onValueChange={setExpiresIn}>
                  <SelectTrigger aria-label={t("agent.ttl")}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="15m">{t("agent.ttl.15m")}</SelectItem>
                    <SelectItem value="1h">{t("agent.ttl.1h")}</SelectItem>
                    <SelectItem value="24h">{t("agent.ttl.24h")}</SelectItem>
                    <SelectItem value="never">{t("agent.ttl.never")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] p-2.5">
              <span className="font-medium text-[var(--fg-secondary)]">{t("agent.prefs.capabilities")}</span>
              <div className="grid grid-cols-2 gap-1.5">
                {ALL_AREAS.map((area) => {
                  const cur = permissions[area] ?? "none";
                  return (
                    <div key={area} className="flex items-center justify-between gap-2 rounded bg-[var(--bg-app)] px-2 py-1">
                      <span className="capitalize">{area}</span>
                      <button type="button" onClick={() => setPermissions((prev) => ({ ...prev, [area]: cur === "none" ? "read" : cur === "read" ? "write" : "none" }))}>
                        <Badge variant={cur === "write" ? "amber" : cur === "read" ? "blue" : "outline"}>{cur}</Badge>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            <DialogFooter>
              {editToken ? (
                <Button size="sm" variant="outline" disabled={regenMut.isPending} onClick={() => regenMut.mutate({ id: editToken.id, expiresIn: expiresIn === "never" ? undefined : expiresIn })}>
                  <RefreshCw className="h-3.5 w-3.5" /><span>{t("agent.tokenRegenerate")}</span>
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>{t("common.cancel")}</Button>
              <Button size="sm" variant="primary" disabled={createMut.isPending || editMut.isPending || !name.trim()} onClick={handleSubmit}>
                {editToken ? t("common.save") : t("agent.prefs.mintButton")}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
