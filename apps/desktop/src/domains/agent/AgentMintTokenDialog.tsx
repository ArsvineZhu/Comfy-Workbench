import { useState } from "react";
import type {
  GrantSpec,
  ImageLevel,
  MintedTokenView,
  PermissionArea,
  PermissionLevel,
  ResourceScope,
  TokenView,
} from "@comfy-workbench/protocol";
import { Check, Copy, KeyRound, RefreshCw } from "lucide-react";
import { useI18n, type MessageKey } from "@/infra/i18n";
import { useOpMutation } from "@/infra/query";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ErrorCard,
  Input,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  copyToClipboard,
} from "@/ui";
import "@/styles/domains/agent.css";

export interface AgentMintTokenDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly editToken?: TokenView | null;
}

type RolePreset = "reviewer" | "collaborator" | "operator";

const ALL_AREAS: readonly PermissionArea[] = [
  "studio",
  "runs",
  "assets",
  "lora",
  "compute",
  "models",
  "settings",
];

const AREA_LABEL_KEYS: Readonly<Record<PermissionArea, MessageKey>> = {
  studio: "agent.area.studio",
  runs: "agent.area.runs",
  assets: "agent.area.assets",
  lora: "agent.area.lora",
  compute: "agent.area.compute",
  models: "agent.area.models",
  settings: "agent.area.settings",
};

const PERMISSION_LABEL_KEYS: Readonly<Record<PermissionLevel, MessageKey>> = {
  none: "agent.perm.none",
  read: "agent.perm.read",
  write: "agent.perm.write",
};

function presetPermissions(preset: RolePreset): Partial<Record<PermissionArea, PermissionLevel>> {
  if (preset === "reviewer") {
    return {
      studio: "read",
      runs: "read",
      assets: "read",
      lora: "read",
      compute: "read",
      models: "read",
      settings: "none",
    };
  }
  if (preset === "collaborator") {
    return {
      studio: "write",
      runs: "read",
      assets: "write",
      lora: "write",
      compute: "read",
      models: "read",
      settings: "none",
    };
  }
  return {
    studio: "write",
    runs: "write",
    assets: "write",
    lora: "write",
    compute: "write",
    models: "read",
    settings: "none",
  };
}

interface MintFormDraft {
  readonly sessionKey: string;
  readonly name: string;
  readonly note: string;
  readonly preset: RolePreset;
  readonly scope: ResourceScope;
  readonly images: ImageLevel;
  readonly expiresIn: string;
  readonly permissions: Partial<Record<PermissionArea, PermissionLevel>>;
  readonly minted: MintedTokenView | null;
  readonly copied: boolean;
}

function buildMintDraft(sessionKey: string, editToken: TokenView | null): MintFormDraft {
  if (editToken) {
    return {
      sessionKey,
      name: editToken.name,
      note: editToken.note,
      preset: "collaborator",
      scope: editToken.scope,
      images: editToken.images,
      expiresIn: "24h",
      permissions: editToken.permissions,
      minted: null,
      copied: false,
    };
  }
  return {
    sessionKey,
    name: "",
    note: "",
    preset: "collaborator",
    scope: "selected",
    images: "safeImages",
    expiresIn: "24h",
    permissions: presetPermissions("collaborator"),
    minted: null,
    copied: false,
  };
}

export function AgentMintTokenDialog({
  open,
  onOpenChange,
  editToken = null,
}: AgentMintTokenDialogProps) {
  const { t } = useI18n();
  const sessionKey = open ? `${editToken?.id ?? "new"}:${editToken?.name ?? ""}` : "closed";
  const [draftState, setDraftState] = useState<MintFormDraft>(() =>
    buildMintDraft(sessionKey, editToken),
  );

  const form =
    draftState.sessionKey === sessionKey ? draftState : buildMintDraft(sessionKey, editToken);
  const patchForm = (patch: Partial<Omit<MintFormDraft, "sessionKey">>) => {
    setDraftState((prev) => ({
      ...(prev.sessionKey === sessionKey ? prev : buildMintDraft(sessionKey, editToken)),
      ...patch,
    }));
  };

  const createMut = useOpMutation("token.create", {
    invalidateDomains: ["auth"],
    onSuccess: (minted) => patchForm({ minted, copied: false }),
  });
  const editMut = useOpMutation("token.edit", {
    invalidateDomains: ["auth"],
    onSuccess: () => onOpenChange(false),
  });
  const regenMut = useOpMutation("token.regenerate", {
    invalidateDomains: ["auth"],
    onSuccess: (minted) => patchForm({ minted, copied: false }),
  });

  const handleSubmit = () => {
    const trimmedName = form.name.trim();
    if (!trimmedName) return;
    const ttl = form.expiresIn === "never" ? undefined : form.expiresIn;
    if (editToken) {
      editMut.mutate({
        id: editToken.id,
        name: trimmedName,
        note: form.note.trim(),
        scope: form.scope,
        images: form.images,
        permissions: form.permissions,
        expiresIn: ttl,
      });
      return;
    }
    const grant: GrantSpec = {
      ownerLevel: false,
      scope: form.scope,
      permissions: form.permissions,
      images: form.images,
      resources: [],
    };
    createMut.mutate({
      name: trimmedName,
      note: form.note.trim() || undefined,
      grant,
      expiresIn: ttl,
    });
  };

  const handleCopyPlaintext = async () => {
    if (form.minted && (await copyToClipboard(form.minted.plaintext))) {
      patchForm({ copied: true });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-[var(--fg-secondary)]" />
            <DialogTitle>
              {editToken ? t("agent.tokenEditTitle") : t("agent.prefs.mintTitle")}
            </DialogTitle>
          </div>
        </DialogHeader>
        {createMut.error ? <ErrorCard error={createMut.error} className="mt-2" /> : null}
        {editMut.error ? <ErrorCard error={editMut.error} className="mt-2" /> : null}
        {regenMut.error ? <ErrorCard error={regenMut.error} className="mt-2" /> : null}

        {form.minted ? (
          <div className="mt-3 space-y-3" data-testid="minted-token-view">
            <p className="text-xs text-[var(--geist-amber)]">{t("agent.prefs.copyOnceHint")}</p>
            <div className="ui-code-row">
              <code className="ui-code-box" data-testid="minted-token-plaintext">
                {form.minted.plaintext}
              </code>
              <Button size="sm" variant="primary" onClick={() => void handleCopyPlaintext()}>
                {form.copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{t(form.copied ? "common.copied" : "common.copy")}</span>
              </Button>
            </div>
            <DialogFooter>
              <Button size="sm" variant="secondary" onClick={() => onOpenChange(false)}>
                {t("agent.prefs.dismissToken")}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="mt-3 space-y-3 text-xs">
            <label className="block space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("agent.prefs.tokenName")}</span>
              <Input
                value={form.name}
                onChange={(e) => patchForm({ name: e.target.value })}
                placeholder={t("agent.newTokenPlaceholder")}
                aria-label={t("agent.prefs.tokenName")}
              />
            </label>

            {!editToken ? (
              <div className="space-y-1">
                <span className="text-[var(--fg-secondary)]">
                  {t("agent.prefs.mintPresetLabel")}
                </span>
                <div>
                  <SegmentedControl
                    size="sm"
                    kind="selection"
                    aria-label={t("agent.prefs.mintPresetLabel")}
                    value={form.preset}
                    onValueChange={(next) =>
                      patchForm({ preset: next, permissions: presetPermissions(next) })
                    }
                    options={[
                      { value: "reviewer", label: t("agent.preset.reviewer.label") },
                      { value: "collaborator", label: t("agent.preset.collaborator.label") },
                      { value: "operator", label: t("agent.preset.operator.label") },
                    ]}
                  />
                </div>
              </div>
            ) : null}

            <div className="grid gap-2.5 sm:grid-cols-3">
              <div className="space-y-1">
                <span className="text-[var(--fg-secondary)]">{t("agent.mediaPolicy")}</span>
                <Select
                  value={form.images}
                  onValueChange={(v) => patchForm({ images: v as ImageLevel })}
                >
                  <SelectTrigger aria-label={t("agent.mediaPolicy")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="metadataOnly">{t("agent.media.metadataOnly")}</SelectItem>
                    <SelectItem value="safeImages">{t("agent.media.safeImagesOnly")}</SelectItem>
                    <SelectItem value="allImages">{t("agent.media.includeNsfw")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <span className="text-[var(--fg-secondary)]">{t("agent.scopeLabel")}</span>
                <Select
                  value={form.scope}
                  onValueChange={(v) => patchForm({ scope: v as ResourceScope })}
                >
                  <SelectTrigger aria-label={t("agent.scopeLabel")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="selected">{t("agent.scope.selected")}</SelectItem>
                    <SelectItem value="all">{t("agent.scope.all")}</SelectItem>
                    <SelectItem value="metadataOnly">{t("agent.scope.metadataOnly")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <span className="text-[var(--fg-secondary)]">{t("agent.ttl")}</span>
                <Select
                  value={form.expiresIn}
                  onValueChange={(expiresIn) => patchForm({ expiresIn })}
                >
                  <SelectTrigger aria-label={t("agent.ttl")}>
                    <SelectValue />
                  </SelectTrigger>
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
              <span className="font-medium text-[var(--fg-secondary)]">
                {t("agent.prefs.capabilities")}
              </span>
              <div className="grid grid-cols-2 gap-1.5">
                {ALL_AREAS.map((area) => {
                  const cur = form.permissions[area] ?? "none";
                  const areaLabel = t(AREA_LABEL_KEYS[area]);
                  const levelLabel = t(PERMISSION_LABEL_KEYS[cur]);
                  return (
                    <div
                      key={area}
                      className="flex items-center justify-between gap-2 rounded bg-[var(--bg-app)] px-2 py-1"
                    >
                      <span>{areaLabel}</span>
                      <button
                        type="button"
                        aria-label={`${areaLabel}: ${levelLabel}`}
                        onClick={() =>
                          patchForm({
                            permissions: {
                              ...form.permissions,
                              [area]: cur === "none" ? "read" : cur === "read" ? "write" : "none",
                            },
                          })
                        }
                      >
                        <Badge
                          variant={cur === "write" ? "amber" : cur === "read" ? "blue" : "outline"}
                        >
                          {levelLabel}
                        </Badge>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            <DialogFooter>
              {editToken ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={regenMut.isPending}
                  onClick={() =>
                    regenMut.mutate({
                      id: editToken.id,
                      expiresIn: form.expiresIn === "never" ? undefined : form.expiresIn,
                    })
                  }
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>{t("agent.tokenRegenerate")}</span>
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
                {t("common.cancel")}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={createMut.isPending || editMut.isPending || !form.name.trim()}
                onClick={handleSubmit}
              >
                {editToken ? t("common.save") : t("agent.prefs.mintButton")}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
