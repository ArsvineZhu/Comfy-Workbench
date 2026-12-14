import { useState } from "react";
import type {
  ComputeColabStageInput,
  ComputeColabTunnelInput,
  ComputeColabTunnelView,
  ComputeColabUpInput,
  ComputeInstanceView,
  ComputeSshKeyView,
  RemoteExecOutput,
  RemoteSessionState,
  StageProfileView,
} from "@comfy-workbench/protocol";
import { Cloud, Copy, KeyRound, Layers, Link2, Loader2, PowerOff, Rocket, Share2 } from "lucide-react";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, ConfirmDialog, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch } from "../../ui";
import { COLAB_GPU_OPTIONS, STAGE_TIER_ORDER, tx } from "./computeTypes";

interface ComputeColabPanelProps {
  readonly colabAuthed: boolean;
  readonly colabInstances: readonly ComputeInstanceView[];
  readonly stageProfiles: readonly StageProfileView[];
  readonly sessionState: RemoteSessionState | null;
  readonly sshKeyView: ComputeSshKeyView | null;
  readonly tunnelView: ComputeColabTunnelView | null;
  readonly shareExecOutput: RemoteExecOutput | null;
  readonly busy: boolean;
  readonly onAuthStart: () => Promise<{ flowId: string; authUrl: string }>;
  readonly onAuthComplete: (flowId: string, code: string) => Promise<void>;
  readonly onCreateSshKey: (keyName: string, overwrite: boolean) => Promise<void>;
  readonly onColabUp: (input: ComputeColabUpInput) => Promise<void>;
  readonly onColabStage: (input: ComputeColabStageInput) => Promise<void>;
  readonly onColabTunnel: (input: ComputeColabTunnelInput) => Promise<void>;
  readonly onColabShare: (sessionName: string | undefined, shareUrl: string) => Promise<void>;
  readonly onColabStop: (sessionName: string | undefined) => Promise<void>;
  readonly onCopyText: (value: string, label: string) => void;
}

interface ColabOAuthFlowState {
  readonly flowId: string;
  readonly authUrl: string;
  readonly authCode: string;
}

interface ColabSshKeyFormState {
  readonly keyName: string;
  readonly overwrite: boolean;
}

interface ColabLaunchFormState {
  readonly gpu: string;
  readonly sessionName: string;
  readonly stageProfile: string;
  readonly mountDrive: boolean;
  readonly openTunnel: boolean;
  readonly localPortText: string;
  readonly remotePortText: string;
}

interface ColabStageFormState {
  readonly selectedTiers: readonly string[];
  readonly includeDriveLoras: boolean;
}

interface ColabTunnelFormState {
  readonly remoteAddr: string;
  readonly keyPath: string;
  readonly shareUrlInput: string;
}

export function ComputeColabPanel({
  colabAuthed,
  colabInstances,
  stageProfiles,
  sessionState,
  sshKeyView,
  tunnelView,
  shareExecOutput,
  busy,
  onAuthStart,
  onAuthComplete,
  onCreateSshKey,
  onColabUp,
  onColabStage,
  onColabTunnel,
  onColabShare,
  onColabStop,
  onCopyText,
}: ComputeColabPanelProps): React.JSX.Element {
  const { locale, t } = useI18n();

  const [oauthFlow, setOauthFlow] = useState<ColabOAuthFlowState>({
    flowId: "",
    authUrl: "",
    authCode: "",
  });
  const [sshForm, setSshForm] = useState<ColabSshKeyFormState>({
    keyName: "colab_ed25519",
    overwrite: false,
  });
  const [launchForm, setLaunchForm] = useState<ColabLaunchFormState>(() => ({
    gpu: "L4",
    sessionName: "comfy-l4",
    stageProfile: stageProfiles[0]?.name ?? "wai",
    mountDrive: true,
    openTunnel: true,
    localPortText: "18188",
    remotePortText: "8188",
  }));
  const [stageForm, setStageForm] = useState<ColabStageFormState>({
    selectedTiers: ["required", "styleLora"],
    includeDriveLoras: true,
  });
  const [tunnelForm, setTunnelForm] = useState<ColabTunnelFormState>({
    remoteAddr: "127.0.0.1:8188",
    keyPath: "",
    shareUrlInput: "",
  });
  const [confirmStopSession, setConfirmStopSession] = useState<string | null>(null);

  const toggleTier = (tier: string) => {
    setStageForm((prev) => ({
      ...prev,
      selectedTiers: prev.selectedTiers.includes(tier)
        ? prev.selectedTiers.filter((item) => item !== tier)
        : [...prev.selectedTiers, tier],
    }));
  };

  const handleStartOAuth = async () => {
    const started = await onAuthStart();
    setOauthFlow((prev) => ({ ...prev, flowId: started.flowId, authUrl: started.authUrl }));
  };

  const handleCompleteOAuth = async () => {
    if (!oauthFlow.flowId || !oauthFlow.authCode.trim()) {
      return;
    }
    await onAuthComplete(oauthFlow.flowId, oauthFlow.authCode.trim());
    setOauthFlow((prev) => ({ ...prev, authCode: "" }));
  };

  const parsedLocalPort = Number.parseInt(launchForm.localPortText, 10);
  const parsedRemotePort = Number.parseInt(launchForm.remotePortText, 10);
  const effectiveProfile = launchForm.stageProfile || stageProfiles[0]?.name || "wai";

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-[var(--geist-blue)]" />
              <h3 className="text-xs font-semibold">{t("auth.title")}</h3>
              <Badge variant={colabAuthed || sessionState?.authenticated ? "green" : "amber"}>
                {colabAuthed || sessionState?.authenticated
                  ? t("compute.authorized")
                  : t("compute.notLoggedIn")}
              </Badge>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => void handleStartOAuth()}
            >
              <span>{tx(locale, "发起 Google OAuth", "Start Google OAuth")}</span>
            </Button>
          </div>
          {sessionState ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 text-xs">
              {sessionState.account ? <Badge variant="blue">{sessionState.account}</Badge> : null}
              {sessionState.hardware ? <Badge variant="outline">{sessionState.hardware}</Badge> : null}
              <Badge variant={sessionState.driveMounted ? "green" : "outline"}>
                Drive: {sessionState.driveMounted ? "Mounted" : "Unmounted"}
              </Badge>
              {sessionState.tunnelPort ? (
                <Badge variant="blue">127.0.0.1:{sessionState.tunnelPort}</Badge>
              ) : null}
            </div>
          ) : null}
          {oauthFlow.authUrl ? (
            <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <code className="truncate font-mono text-[11px] text-[var(--geist-blue)]">{oauthFlow.authUrl}</code>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onCopyText(oauthFlow.authUrl, "OAuth URL")}
                >
                  <Copy className="h-3 w-3" />
                  <span>{t("auth.copyLink")}</span>
                </Button>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  value={oauthFlow.authCode}
                  onChange={(e) => setOauthFlow((prev) => ({ ...prev, authCode: e.currentTarget.value }))}
                  placeholder={tx(locale, "粘贴 Google 授权码 (4/0A…)…", "Paste OAuth verification code…")}
                  aria-label={t("auth.codeLabel")}
                  className="font-mono"
                />
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || !oauthFlow.flowId || !oauthFlow.authCode.trim()}
                  onClick={() => void handleCompleteOAuth()}
                >
                  {t("auth.submitCode")}
                </Button>
              </div>
            </div>
          ) : null}
        </Card>
        <Card className="p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-[var(--fg-secondary)]" />
              <h3 className="text-xs font-semibold">
                {tx(locale, "原生 Ed25519 SSH 隧道密钥", "Native Ed25519 SSH Tunnel Key")}
              </h3>
              {sshKeyView ? <Badge variant="green">Ed25519</Badge> : null}
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => void onCreateSshKey(sshForm.keyName.trim() || "colab_ed25519", sshForm.overwrite)}
            >
              <span>{t("compute.generateKey")}</span>
            </Button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <Input
              value={sshForm.keyName}
              onChange={(e) => setSshForm((prev) => ({ ...prev, keyName: e.currentTarget.value }))}
              aria-label="SSH key name"
              className="w-44 font-mono"
            />
            <div className="flex items-center gap-1.5 text-[var(--fg-secondary)]">
              <span>{tx(locale, "覆盖既有密钥", "Overwrite Existing")}</span>
              <Switch
                checked={sshForm.overwrite}
                aria-label="Overwrite existing SSH key"
                onCheckedChange={(overwrite) => setSshForm((prev) => ({ ...prev, overwrite }))}
              />
            </div>
          </div>
          {sshKeyView ? (
            <div className="space-y-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 font-mono text-[11px]">
              <div className="truncate text-[var(--fg-secondary)]">
                SHA256: {sshKeyView.fingerprint}
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[var(--fg-muted)]">{sshKeyView.publicKeyPath}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onCopyText(sshKeyView.authorizedKey, "SSH public key")}
                >
                  <Copy className="h-3 w-3" />
                  <span>{t("common.copy")}</span>
                </Button>
              </div>
            </div>
          ) : null}
        </Card>
      </div>
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cloud className="h-4 w-4 text-[var(--geist-blue)]" />
            <h3 className="text-xs font-semibold">{t("compute.createColabTitle")}</h3>
            <Badge variant="blue">RiskProtected</Badge>
          </div>
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() =>
              void onColabUp({
                sessionName: launchForm.sessionName.trim() || `comfy-${launchForm.gpu.toLowerCase()}`,
                gpu: launchForm.gpu,
                stageProfile: effectiveProfile,
                mountDrive: launchForm.mountDrive,
                openTunnel: launchForm.openTunnel,
                ...(Number.isInteger(parsedLocalPort) && parsedLocalPort > 0
                  ? { localPort: parsedLocalPort }
                  : {}),
                ...(Number.isInteger(parsedRemotePort) && parsedRemotePort > 0
                  ? { remotePort: parsedRemotePort }
                  : {}),
              })
            }
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Rocket className="h-3.5 w-3.5" />}
            <span>{t("compute.createColabSubmit")}</span>
          </Button>
        </div>
        <div className="grid gap-3 text-xs sm:grid-cols-3">
          <div className="space-y-1">
            <span className="text-[var(--fg-secondary)]">{t("compute.gpuSpec")}</span>
            <Select
              value={launchForm.gpu}
              onValueChange={(next) =>
                setLaunchForm((prev) => ({
                  ...prev,
                  gpu: next,
                  sessionName: prev.sessionName.startsWith("comfy-")
                    ? `comfy-${next.toLowerCase()}`
                    : prev.sessionName,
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
          <div className="space-y-1">
            <span className="text-[var(--fg-secondary)]">{t("compute.sessionName")}</span>
            <Input
              value={launchForm.sessionName}
              onChange={(e) => setLaunchForm((prev) => ({ ...prev, sessionName: e.currentTarget.value }))}
              aria-label={t("compute.sessionName")}
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <span className="text-[var(--fg-secondary)]">
              {tx(locale, "预热模型档位", "Warmup Stage Profile")}
            </span>
            <Select
              value={effectiveProfile}
              onValueChange={(stageProfile) => setLaunchForm((prev) => ({ ...prev, stageProfile }))}
            >
              <SelectTrigger aria-label="Colab stage profile">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(stageProfiles.length > 0
                  ? stageProfiles
                  : [{ name: "wai", groups: [], totalBytes: 0, modelsCount: 0 }]
                ).map((prof) => (
                  <SelectItem key={prof.name} value={prof.name}>
                    {prof.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className="grid gap-3 pt-1 text-xs sm:grid-cols-4 items-center">
          <div className="flex items-center justify-between gap-2 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-1.5">
            <span>{tx(locale, "挂载 Google Drive", "Mount Google Drive")}</span>
            <Switch
              checked={launchForm.mountDrive}
              aria-label="Mount Google Drive"
              onCheckedChange={(mountDrive) => setLaunchForm((prev) => ({ ...prev, mountDrive }))}
            />
          </div>
          <div className="flex items-center justify-between gap-2 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-1.5">
            <span>{tx(locale, "自动建立 127.0.0.1 隧道", "Auto Open Loopback Tunnel")}</span>
            <Switch
              checked={launchForm.openTunnel}
              aria-label="Open SSH tunnel"
              onCheckedChange={(openTunnel) => setLaunchForm((prev) => ({ ...prev, openTunnel }))}
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[var(--fg-secondary)]">Local Port</span>
            <Input
              type="number"
              value={launchForm.localPortText}
              onChange={(e) => setLaunchForm((prev) => ({ ...prev, localPortText: e.currentTarget.value }))}
              aria-label="Local tunnel port"
              className="w-24 font-mono"
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[var(--fg-secondary)]">Remote Port</span>
            <Input
              type="number"
              value={launchForm.remotePortText}
              onChange={(e) => setLaunchForm((prev) => ({ ...prev, remotePortText: e.currentTarget.value }))}
              aria-label="Remote ComfyUI port"
              className="w-24 font-mono"
            />
          </div>
        </div>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-[var(--fg-secondary)]" />
              <h3 className="text-xs font-semibold">
                {tx(locale, "热预热模型至云端 NVMe (compute.colab.stage)", "Stage Models to Colab NVMe")}
              </h3>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void onColabStage({
                  sessionName: launchForm.sessionName.trim() || undefined,
                  stageProfile: effectiveProfile,
                  tiers: stageForm.selectedTiers,
                  includeDriveLoras: stageForm.includeDriveLoras,
                })
              }
            >
              <span>{tx(locale, "开始云端预热", "Stage Models")}</span>
            </Button>
          </div>
          <div className="flex flex-wrap gap-1.5 text-xs">
            {STAGE_TIER_ORDER.map((tier) => {
              const active = stageForm.selectedTiers.includes(tier);
              return (
                <button
                  key={tier}
                  type="button"
                  onClick={() => toggleTier(tier)}
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] cursor-pointer ${
                    active
                      ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                      : "border-[var(--border-hairline)] text-[var(--fg-secondary)]"
                  }`}
                >
                  {tier}
                </button>
              );
            })}
          </div>
          <div className="flex items-center justify-between text-xs text-[var(--fg-secondary)]">
            <span>{tx(locale, "同步 Google Drive 自训 LoRA 目录", "Include Google Drive LoRAs")}</span>
            <Switch
              checked={stageForm.includeDriveLoras}
              aria-label="Include Google Drive LoRAs"
              onCheckedChange={(includeDriveLoras) => setStageForm((prev) => ({ ...prev, includeDriveLoras }))}
            />
          </div>
        </Card>
        <Card className="p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Link2 className="h-4 w-4 text-[var(--geist-blue)]" />
              <h3 className="text-xs font-semibold">
                {tx(locale, "原生 x/crypto/ssh 回环隧道与会话控制", "Native SSH Loopback Tunnel & Session Control")}
              </h3>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  void onColabTunnel({
                    sessionName: launchForm.sessionName.trim() || undefined,
                    ...(Number.isInteger(parsedLocalPort) && parsedLocalPort > 0
                      ? { localPort: parsedLocalPort }
                      : {}),
                    ...(tunnelForm.remoteAddr.trim() ? { remoteAddr: tunnelForm.remoteAddr.trim() } : {}),
                    ...(tunnelForm.keyPath.trim() ? { sshKeyPath: tunnelForm.keyPath.trim() } : {}),
                  })
                }
              >
                <Link2 className="h-3.5 w-3.5" />
                <span>{tx(locale, "重连隧道", "Connect Tunnel")}</span>
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  setConfirmStopSession(
                    launchForm.sessionName.trim() || colabInstances[0]?.name || "default",
                  )
                }
              >
                <PowerOff className="h-3.5 w-3.5" />
                <span>{tx(locale, "释放会话", "Stop Session")}</span>
              </Button>
            </div>
          </div>
          <div className="grid gap-2 text-xs sm:grid-cols-2">
            <Input
              value={tunnelForm.remoteAddr}
              onChange={(e) => setTunnelForm((prev) => ({ ...prev, remoteAddr: e.currentTarget.value }))}
              placeholder="127.0.0.1:8188"
              aria-label="Tunnel remote address"
              className="font-mono"
            />
            <Input
              value={tunnelForm.keyPath}
              onChange={(e) => setTunnelForm((prev) => ({ ...prev, keyPath: e.currentTarget.value }))}
              placeholder={tx(locale, "可选自定义私钥路径…", "Optional SSH private key path…")}
              aria-label="Tunnel SSH key path"
              className="font-mono"
            />
          </div>
          {tunnelView ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 text-xs">
              <span className="compute-tunnel-pill">
                {tunnelView.baseUrl} ({tunnelView.state})
              </span>
              <span className="font-mono text-[11px] text-[var(--fg-muted)]">
                recoveries: {tunnelView.recoveries}
              </span>
            </div>
          ) : null}
          <div className="flex items-center gap-2 border-t border-[var(--border-hairline)] pt-2.5">
            <Input
              value={tunnelForm.shareUrlInput}
              onChange={(e) => setTunnelForm((prev) => ({ ...prev, shareUrlInput: e.currentTarget.value }))}
              placeholder={tx(locale, "输入 Colab 共享链接或挂载 URL…", "Colab share URL…")}
              aria-label="Colab share URL"
              className="font-mono"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !tunnelForm.shareUrlInput.trim()}
              onClick={() =>
                void onColabShare(launchForm.sessionName.trim() || undefined, tunnelForm.shareUrlInput.trim())
              }
            >
              <Share2 className="h-3.5 w-3.5" />
              <span>{tx(locale, "绑定共享", "Bind Share")}</span>
            </Button>
          </div>
          {shareExecOutput ? (
            <pre className="max-h-24 overflow-auto rounded bg-[var(--bg-app)] p-2 font-mono text-[10px] text-[var(--fg-secondary)]">
              [exit {shareExecOutput.exitCode}] {shareExecOutput.output}
            </pre>
          ) : null}
        </Card>
      </div>
      <ConfirmDialog
        open={confirmStopSession !== null}
        onOpenChange={(open) => !open && setConfirmStopSession(null)}
        title={t("compute.confirmDownTitle")}
        description={t("compute.confirmDownDesc", { session: confirmStopSession ?? "" })}
        confirmLabel={t("compute.confirmDownBtn")}
        busy={busy}
        onConfirm={() => {
          const sess = confirmStopSession;
          setConfirmStopSession(null);
          void onColabStop(sess === "default" ? undefined : sess ?? undefined);
        }}
      />
    </div>
  );
}
