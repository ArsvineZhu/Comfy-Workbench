import { useState } from "react";
import {
  Check,
  Cloud,
  Copy,
  HardDriveDownload,
  KeyRound,
  Link2,
  Play,
  Plus,
  PowerOff,
  Share2,
} from "lucide-react";
import type {
  ComputeColabStageInput,
  ComputeColabTunnelView,
  ComputeColabUpInput,
  ComputeSshKeyView,
  ModelEntry,
  StageProfileView,
  StageTier,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  formatBinaryBytes,
} from "../../ui";
import { COLAB_GPU_OPTIONS, FRIENDLY_MODEL_TITLES, formatTierLabel } from "./computeTypes";

export interface ComputeStageProfileRowProps {
  readonly profiles: readonly StageProfileView[];
  readonly models: readonly ModelEntry[];
  readonly profile: string;
  readonly stageInclude: readonly string[];
  readonly stageDriveLoras: boolean;
  readonly onSelectProfile: (profile: string) => void;
  readonly onChangeInclude: (include: string[]) => void;
  readonly onChangeDriveLoras: (enabled: boolean) => void;
}

export function ComputeStageProfileRow({
  profiles,
  models,
  profile,
  stageInclude,
  stageDriveLoras,
  onSelectProfile,
  onChangeInclude,
  onChangeDriveLoras,
}: ComputeStageProfileRowProps) {
  const { t } = useI18n();
  const [showRequired, setShowRequired] = useState(false);
  const [showOptionalPicker, setShowOptionalPicker] = useState(false);

  const profileOptions =
    profiles.length > 0
      ? profiles
      : [
          { name: "wai", groups: ["checkpoints"], totalBytes: 0, modelsCount: 0 },
          { name: "noobai", groups: ["checkpoints"], totalBytes: 0, modelsCount: 0 },
          { name: "all", groups: ["checkpoints"], totalBytes: 0, modelsCount: 0 },
          { name: "none", groups: [], totalBytes: 0, modelsCount: 0 },
        ];

  const activeProfile = profileOptions.find((p) => p.name === profile) ?? profileOptions[0]!;

  const requiredSpecs =
    activeProfile.models && activeProfile.models.length > 0
      ? activeProfile.models.filter((m) => m.tier === "required")
      : models
          .map((m) => m.spec)
          .filter(
            (s) =>
              s.tier === "required" &&
              (activeProfile.groups.length === 0 || activeProfile.groups.includes(s.group)),
          );

  const optionalSpecs = models.map((m) => m.spec).filter((s) => s.tier !== "required");

  const includeSet = new Set(stageInclude);
  const addedBytes = optionalSpecs
    .filter((s) => includeSet.has(s.id))
    .reduce((acc, s) => acc + s.bytes, 0);
  const totalBytes = activeProfile.totalBytes + addedBytes;

  const toggleOptional = (id: string) => {
    if (includeSet.has(id)) {
      onChangeInclude(stageInclude.filter((x) => x !== id));
    } else {
      onChangeInclude([...stageInclude, id]);
    }
  };

  const profileTitle = (name: string): string => {
    if (name === "wai") return t("compute.stageProfile.wai.title");
    if (name === "noobai") return t("compute.stageProfile.noobai.title");
    if (name === "all") return t("compute.stageProfile.all.title");
    if (name === "none") return t("compute.stageProfile.none.title");
    return name;
  };

  const optionalTiers: readonly StageTier[] = ["styleLora", "characterLora", "optionalExtra"];

  return (
    <div className="stage-profile text-xs">
      <div className="stage-profile__top">
        <div className="space-y-0.5">
          <div className="font-semibold">{t("compute.stageProfile")}</div>
          <div className="text-[11px] text-[var(--fg-muted)]">{t("compute.stageProfileSub")}</div>
        </div>
        <div className="w-56">
          <Select value={activeProfile.name} onValueChange={onSelectProfile}>
            <SelectTrigger aria-label={t("compute.stageProfile")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {profileOptions.map((prof) => (
                <SelectItem key={prof.name} value={prof.name}>
                  {profileTitle(prof.name)} ({formatBinaryBytes(prof.totalBytes)})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="stage-profile__summary">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="stage-profile__chips">
            <Badge variant="blue">{t("compute.stageProfile.requiredBadge")}</Badge>
            <span className="stage-profile__chip">
              {activeProfile.modelsCount} · {formatBinaryBytes(activeProfile.totalBytes)}
            </span>
            {stageInclude.map((id) => (
              <button
                key={id}
                type="button"
                className="stage-profile__chip stage-profile__chip--added"
                onClick={() => toggleOptional(id)}
              >
                <span>+{FRIENDLY_MODEL_TITLES[id] ?? id}</span>
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            {requiredSpecs.length > 0 ? (
              <Button size="sm" variant="ghost" onClick={() => setShowRequired((prev) => !prev)}>
                {showRequired
                  ? t("compute.stageProfile.hideRequired")
                  : t("compute.stageProfile.showRequired")}
              </Button>
            ) : null}
            {optionalSpecs.length > 0 ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setShowOptionalPicker((prev) => !prev)}
              >
                <Plus className="h-3 w-3" />
                <span>
                  {showOptionalPicker
                    ? t("compute.stageProfile.hideMore")
                    : t("compute.stageProfile.addMore")}
                </span>
              </Button>
            ) : null}
          </div>
        </div>

        {showRequired && requiredSpecs.length > 0 ? (
          <div className="grid grid-cols-1 gap-1 border-t border-[var(--border-hairline)] pt-2 text-[11px] sm:grid-cols-2">
            {requiredSpecs.map((spec) => (
              <div key={spec.id} className="flex items-center justify-between gap-2">
                <span className="truncate font-mono">
                  {FRIENDLY_MODEL_TITLES[spec.id] ?? spec.saveAs}
                </span>
                <span className="font-mono text-[var(--fg-muted)]">
                  {formatBinaryBytes(spec.bytes)}
                </span>
              </div>
            ))}
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2">
          <div>
            <div className="font-medium">{t("compute.stageProfile.driveLorasLabel")}</div>
            <div className="text-[11px] text-[var(--fg-muted)]">
              {t("compute.stageProfile.driveLorasSub")}
            </div>
          </div>
          <Switch
            checked={stageDriveLoras}
            onCheckedChange={onChangeDriveLoras}
            aria-label={t("compute.includeDriveLoras")}
          />
        </div>
      </div>

      {showOptionalPicker && optionalSpecs.length > 0 ? (
        <div className="stage-profile__picker">
          <div className="flex items-center justify-between">
            <span className="font-semibold">{t("compute.stageProfile.pickerTitle")}</span>
            {stageInclude.length > 0 ? (
              <Button size="sm" variant="ghost" onClick={() => onChangeInclude([])}>
                {t("compute.stageProfile.clearExtra")}
              </Button>
            ) : null}
          </div>
          {optionalTiers.map((tier) => {
            const tierModels = optionalSpecs.filter((s) => s.tier === tier);
            if (tierModels.length === 0) return null;
            return (
              <div key={tier} className="space-y-1.5">
                <div className="text-[11px] font-medium text-[var(--fg-muted)]">
                  {formatTierLabel(tier, t)}
                </div>
                <div className="stage-profile__grid">
                  {tierModels.map((spec) => {
                    const checked = includeSet.has(spec.id);
                    return (
                      <button
                        key={spec.id}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        className="stage-profile__pick"
                        onClick={() => toggleOptional(spec.id)}
                      >
                        <span className="flex items-center gap-1.5 truncate font-mono text-[11px]">
                          {checked ? <Check className="h-3 w-3 text-[var(--geist-green)]" /> : null}
                          <span className="truncate">
                            {FRIENDLY_MODEL_TITLES[spec.id] ?? spec.saveAs}
                          </span>
                        </span>
                        <span className="font-mono text-[11px] text-[var(--fg-muted)]">
                          {formatBinaryBytes(spec.bytes)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
          <div className="flex justify-between border-t border-[var(--border-hairline)] pt-2 text-[11px] text-[var(--fg-muted)]">
            <span>
              {t("compute.stageProfile.totalEstimate", {
                count: activeProfile.modelsCount + stageInclude.length,
                size: formatBinaryBytes(totalBytes),
              })}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export interface ComputeCreateColabDialogProps {
  readonly open: boolean;
  readonly profiles: readonly StageProfileView[];
  readonly models: readonly ModelEntry[];
  readonly busy: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onLaunchColab: (input: ComputeColabUpInput) => Promise<void>;
}

export function ComputeCreateColabDialog({
  open,
  profiles,
  models,
  busy,
  onOpenChange,
  onLaunchColab,
}: ComputeCreateColabDialogProps) {
  const { t } = useI18n();
  const [form, setForm] = useState({
    gpu: "L4",
    sessionName: "comfy-l4",
    profile: "wai",
    include: [] as string[],
    driveLoras: false,
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogTitle className="flex items-center gap-2 text-sm">
          <Cloud className="h-4 w-4 text-[var(--geist-blue)]" />
          <span>{t("compute.createColabTitle")}</span>
        </DialogTitle>
        <DialogDescription>{t("compute.createColabDesc")}</DialogDescription>

        <div className="space-y-3 text-xs">
          <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]">
            <div className="flex items-center justify-between gap-4 px-3 py-2">
              <span className="text-[var(--fg-secondary)]">{t("compute.gpuSpec")}</span>
              <div className="w-44">
                <Select
                  value={form.gpu}
                  onValueChange={(gpu) =>
                    setForm((prev) => ({
                      ...prev,
                      gpu,
                      sessionName: `comfy-${gpu.toLowerCase()}`,
                    }))
                  }
                >
                  <SelectTrigger aria-label={t("compute.gpuSpec")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {COLAB_GPU_OPTIONS.map((opt) => (
                      <SelectItem key={opt} value={opt}>
                        NVIDIA {opt}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="flex items-center justify-between gap-4 px-3 py-2">
              <span className="text-[var(--fg-secondary)]">{t("compute.sessionName")}</span>
              <Input
                value={form.sessionName}
                onChange={(e) => {
                  const sessionName = e.currentTarget.value;
                  setForm((prev) => ({ ...prev, sessionName }));
                }}
                aria-label={t("compute.sessionName")}
                className="w-44 font-mono"
              />
            </div>

            <ComputeStageProfileRow
              profiles={profiles}
              models={models}
              profile={form.profile}
              stageInclude={form.include}
              stageDriveLoras={form.driveLoras}
              onSelectProfile={(profile) => setForm((prev) => ({ ...prev, profile }))}
              onChangeInclude={(include) => setForm((prev) => ({ ...prev, include }))}
              onChangeDriveLoras={(driveLoras) => setForm((prev) => ({ ...prev, driveLoras }))}
            />
          </div>

          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => {
                onOpenChange(false);
                void onLaunchColab({
                  sessionName: form.sessionName.trim() || `comfy-${form.gpu.toLowerCase()}`,
                  gpu: form.gpu,
                  stageProfile: form.profile,
                  mountDrive: true,
                  openTunnel: true,
                });
              }}
            >
              <Play className="h-3.5 w-3.5" />
              <span>{t("compute.createColabSubmit")}</span>
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface ComputeColabPanelProps {
  readonly colabAuthed: boolean;
  readonly stageProfiles: readonly StageProfileView[];
  readonly models: readonly ModelEntry[];
  readonly sshKeyInfo: ComputeSshKeyView | null;
  readonly activeTunnel: ComputeColabTunnelView | null;
  readonly busy: boolean;
  readonly onOpenAuthDialog: () => void;
  readonly onCreateSshKey: (keyName: string, overwrite: boolean) => Promise<void>;
  readonly onLaunchColab: (input: ComputeColabUpInput) => Promise<void>;
  readonly onStageColab: (input: ComputeColabStageInput) => Promise<void>;
  readonly onOpenTunnel: (input: {
    sessionName: string;
    localPort?: number;
    remoteAddr?: string;
    sshKeyPath?: string;
  }) => Promise<void>;
  readonly onShareColab: (sessionName: string, shareUrl: string) => Promise<void>;
  readonly onStopColab: (sessionName?: string) => Promise<void>;
  readonly onCopyText: (value: string) => void;
}

export function ComputeColabPanel({
  colabAuthed,
  stageProfiles,
  models,
  sshKeyInfo,
  activeTunnel,
  busy,
  onOpenAuthDialog,
  onCreateSshKey,
  onLaunchColab,
  onStageColab,
  onOpenTunnel,
  onShareColab,
  onStopColab,
  onCopyText,
}: ComputeColabPanelProps) {
  const { t } = useI18n();
  const [sshForm, setSshForm] = useState({ name: "id_ed25519_colab", overwrite: false });
  const [upForm, setUpForm] = useState({
    sessionName: "comfy-l4",
    gpu: "L4",
    profile: "wai",
    include: [] as string[],
    driveLoras: false,
    mountDrive: true,
    openTunnel: true,
    localPort: "8188",
    remotePort: "8188",
  });
  const [tunnelForm, setTunnelForm] = useState({
    remoteAddr: "127.0.0.1:8188",
    keyPath: "",
    shareUrl: "",
    confirmStopOpen: false,
  });

  const handleLaunch = async () => {
    const localPort = Number.parseInt(upForm.localPort, 10) || 8188;
    const remotePort = Number.parseInt(upForm.remotePort, 10) || 8188;
    await onLaunchColab({
      sessionName: upForm.sessionName.trim() || "comfy-l4",
      gpu: upForm.gpu,
      stageProfile: upForm.profile,
      mountDrive: upForm.mountDrive,
      openTunnel: upForm.openTunnel,
      localPort,
      remotePort,
    });
  };

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2 text-xs">
                <KeyRound className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                <span>{t("auth.title")}</span>
                <Badge variant={colabAuthed ? "green" : "amber"}>
                  {colabAuthed ? t("compute.authorized") : t("compute.notLoggedIn")}
                </Badge>
              </CardTitle>
              <Button size="sm" variant="secondary" disabled={busy} onClick={onOpenAuthDialog}>
                <span>{colabAuthed ? t("compute.switchAccount") : t("compute.login")}</span>
              </Button>
            </div>
          </CardHeader>
          <CardContent className="text-xs text-[var(--fg-muted)]">
            {t("compute.createColabDesc")}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2 text-xs">
                <KeyRound className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                <span>{t("compute.sshKey")}</span>
              </CardTitle>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  void onCreateSshKey(sshForm.name.trim() || "id_ed25519_colab", sshForm.overwrite)
                }
              >
                <span>{t("compute.generateKey")}</span>
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={sshForm.name}
                onChange={(e) => {
                  const name = e.currentTarget.value;
                  setSshForm((prev) => ({ ...prev, name }));
                }}
                aria-label={t("compute.sshKeyName")}
                className="flex-1 font-mono"
              />
              <div className="inline-flex items-center gap-1.5 text-[var(--fg-secondary)]">
                <Switch
                  checked={sshForm.overwrite}
                  onCheckedChange={(overwrite) => setSshForm((prev) => ({ ...prev, overwrite }))}
                  aria-label={t("compute.sshOverwrite")}
                />
                <span>{t("compute.sshOverwrite")}</span>
              </div>
            </div>
            {sshKeyInfo ? (
              <div className="flex items-center justify-between gap-2 rounded bg-[var(--bg-app)] p-2 font-mono text-[11px]">
                <span className="truncate">{sshKeyInfo.authorizedKey}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onCopyText(sshKeyInfo.authorizedKey)}
                >
                  <Copy className="h-3 w-3" />
                  <span>{t("common.copy")}</span>
                </Button>
              </div>
            ) : null}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-xs">
              <Cloud className="h-4 w-4 text-[var(--geist-blue)]" />
              <span>{t("compute.createColabTitle")}</span>
            </CardTitle>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  void onStageColab({
                    sessionName: upForm.sessionName.trim() || undefined,
                    stageProfile: upForm.profile,
                    includeDriveLoras: upForm.driveLoras,
                  })
                }
              >
                <HardDriveDownload className="h-3.5 w-3.5" />
                <span>{t("compute.modelsStageNow")}</span>
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => void handleLaunch()}
              >
                <Play className="h-3.5 w-3.5" />
                <span>{t("compute.createColabSubmit")}</span>
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.sessionName")}</span>
              <Input
                value={upForm.sessionName}
                onChange={(e) => {
                  const sessionName = e.currentTarget.value;
                  setUpForm((prev) => ({ ...prev, sessionName }));
                }}
                aria-label={t("compute.sessionName")}
                className="font-mono"
              />
            </div>

            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.gpuSpec")}</span>
              <Select
                value={upForm.gpu}
                onValueChange={(gpu) => setUpForm((prev) => ({ ...prev, gpu }))}
              >
                <SelectTrigger aria-label={t("compute.gpuSpec")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {COLAB_GPU_OPTIONS.map((g) => (
                    <SelectItem key={g} value={g}>
                      NVIDIA {g}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.tunnelLocalPort")}</span>
              <Input
                type="number"
                value={upForm.localPort}
                onChange={(e) => {
                  const localPort = e.currentTarget.value;
                  setUpForm((prev) => ({ ...prev, localPort }));
                }}
                aria-label={t("compute.tunnelLocalPort")}
                className="font-mono"
              />
            </div>

            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("compute.tunnelRemotePort")}</span>
              <Input
                type="number"
                value={upForm.remotePort}
                onChange={(e) => {
                  const remotePort = e.currentTarget.value;
                  setUpForm((prev) => ({ ...prev, remotePort }));
                }}
                aria-label={t("compute.tunnelRemotePort")}
                className="font-mono"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <div className="inline-flex items-center gap-1.5 text-[var(--fg-secondary)]">
              <Switch
                checked={upForm.mountDrive}
                onCheckedChange={(mountDrive) => setUpForm((prev) => ({ ...prev, mountDrive }))}
                aria-label={t("compute.mountDrive")}
              />
              <span>{t("compute.mountDrive")}</span>
            </div>
            <div className="inline-flex items-center gap-1.5 text-[var(--fg-secondary)]">
              <Switch
                checked={upForm.openTunnel}
                onCheckedChange={(openTunnel) => setUpForm((prev) => ({ ...prev, openTunnel }))}
                aria-label={t("compute.openSshTunnel")}
              />
              <span>{t("compute.openSshTunnel")}</span>
            </div>
          </div>

          <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]">
            <ComputeStageProfileRow
              profiles={stageProfiles}
              models={models}
              profile={upForm.profile}
              stageInclude={upForm.include}
              stageDriveLoras={upForm.driveLoras}
              onSelectProfile={(profile) => setUpForm((prev) => ({ ...prev, profile }))}
              onChangeInclude={(include) => setUpForm((prev) => ({ ...prev, include }))}
              onChangeDriveLoras={(driveLoras) => setUpForm((prev) => ({ ...prev, driveLoras }))}
            />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-xs">
              <Link2 className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
              <span>{t("compute.openSshTunnel")}</span>
              {activeTunnel ? <Badge variant="blue">{activeTunnel.baseUrl}</Badge> : null}
            </CardTitle>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  void onOpenTunnel({
                    sessionName: upForm.sessionName.trim() || "comfy-l4",
                    localPort: Number.parseInt(upForm.localPort, 10) || 8188,
                    remoteAddr: tunnelForm.remoteAddr.trim() || undefined,
                    sshKeyPath: tunnelForm.keyPath.trim() || undefined,
                  })
                }
              >
                <Link2 className="h-3.5 w-3.5" />
                <span>{t("compute.reconnectTunnel")}</span>
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => setTunnelForm((prev) => ({ ...prev, confirmStopOpen: true }))}
              >
                <PowerOff className="h-3.5 w-3.5" />
                <span>{t("compute.releaseSession")}</span>
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-3">
          <Input
            value={tunnelForm.remoteAddr}
            onChange={(e) => {
              const remoteAddr = e.currentTarget.value;
              setTunnelForm((prev) => ({ ...prev, remoteAddr }));
            }}
            placeholder="127.0.0.1:8188"
            aria-label={t("compute.tunnelRemoteAddr")}
            className="font-mono"
          />
          <Input
            value={tunnelForm.keyPath}
            onChange={(e) => {
              const keyPath = e.currentTarget.value;
              setTunnelForm((prev) => ({ ...prev, keyPath }));
            }}
            placeholder="~/.ssh/id_ed25519"
            aria-label={t("compute.sshKeyPath")}
            className="font-mono"
          />
          <div className="flex items-center gap-1.5">
            <Input
              value={tunnelForm.shareUrl}
              onChange={(e) => {
                const shareUrl = e.currentTarget.value;
                setTunnelForm((prev) => ({ ...prev, shareUrl }));
              }}
              placeholder="https://colab.research.google.com/"
              aria-label={t("compute.shareUrl")}
              className="flex-1 font-mono"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !tunnelForm.shareUrl.trim()}
              onClick={() =>
                void onShareColab(
                  upForm.sessionName.trim() || "comfy-l4",
                  tunnelForm.shareUrl.trim(),
                )
              }
            >
              <Share2 className="h-3.5 w-3.5" />
              <span>{t("compute.shareLink")}</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={tunnelForm.confirmStopOpen}
        onOpenChange={(confirmStopOpen) => setTunnelForm((prev) => ({ ...prev, confirmStopOpen }))}
        title={t("compute.confirmDownTitle")}
        description={t("compute.confirmDownDesc", {
          session: upForm.sessionName.trim() || "all",
        })}
        confirmLabel={t("compute.confirmDownBtn")}
        variant="destructive"
        busy={busy}
        onConfirm={() => {
          void onStopColab(upForm.sessionName.trim() || undefined).then(() =>
            setTunnelForm((prev) => ({ ...prev, confirmStopOpen: false })),
          );
        }}
      />
    </div>
  );
}
