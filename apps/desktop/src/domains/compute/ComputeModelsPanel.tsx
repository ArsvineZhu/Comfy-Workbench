import { useMemo, useState } from "react";
import type {
  ModelDownloadPayload,
  ModelEntry,
  StageProfileView,
  VisionModelSpec,
} from "@comfy-workbench/protocol";
import { CheckCircle2, Download, Eye, FolderSearch, Layers, Loader2, ShieldCheck, Trash2 } from "lucide-react";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, SearchInput, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch } from "../../ui";
import { FRIENDLY_MODEL_TITLES, STAGE_TIER_ORDER, formatBytes, formatTierLabel, tierBadgeVariant, tx } from "./computeTypes";

interface ComputeModelsPanelProps {
  readonly models: readonly ModelEntry[];
  readonly stageProfiles: readonly StageProfileView[];
  readonly visionSpecs: readonly VisionModelSpec[];
  readonly groupFilter: string;
  readonly tierFilter: string;
  readonly installedOnly: boolean;
  readonly busy: boolean;
  readonly onGroupFilterChange: (group: string) => void;
  readonly onTierFilterChange: (tier: string) => void;
  readonly onInstalledOnlyChange: (installed: boolean) => void;
  readonly onScanInventory: () => Promise<void>;
  readonly onVerifyModel: (id: string) => Promise<void>;
  readonly onDownloadModel: (payload: ModelDownloadPayload) => Promise<void>;
  readonly onDeleteModel: (id: string, removeFile: boolean) => Promise<void>;
}

export function ComputeModelsPanel({
  models,
  stageProfiles,
  visionSpecs,
  groupFilter,
  tierFilter,
  installedOnly,
  busy,
  onGroupFilterChange,
  onTierFilterChange,
  onInstalledOnlyChange,
  onScanInventory,
  onVerifyModel,
  onDownloadModel,
  onDeleteModel,
}: ComputeModelsPanelProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const [searchText, setSearchText] = useState("");
  const [selectedProfileName, setSelectedProfileName] = useState<string>("");
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [removeDiskFile, setRemoveDiskFile] = useState(false);

  const availableGroups = useMemo(() => {
    const groups = new Set(models.map((entry) => entry.spec.group).filter(Boolean));
    return ["all", ...Array.from(groups).sort()];
  }, [models]);

  const filteredModels = useMemo(() => {
    const needle = searchText.trim().toLowerCase();
    if (!needle) {
      return models;
    }
    return models.filter(
      (item) =>
        item.spec.id.toLowerCase().includes(needle) ||
        item.spec.saveAs.toLowerCase().includes(needle) ||
        item.spec.group.toLowerCase().includes(needle),
    );
  }, [models, searchText]);

  const activeProfile = useMemo(
    () =>
      stageProfiles.find((p) => p.name === selectedProfileName) ??
      stageProfiles[0],
    [selectedProfileName, stageProfiles],
  );

  return (
    <div className="space-y-4">
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-[var(--geist-blue)]" />
            <h3 className="text-xs font-semibold">
              {tx(locale, "四层预热模型档位 (Stage Profiles)", "4-Tier Warmup Stage Profiles")}
            </h3>
            <Badge variant="outline">{stageProfiles.length}</Badge>
          </div>
          {stageProfiles.length > 0 ? (
            <div className="w-52">
              <Select
                value={activeProfile?.name ?? ""}
                onValueChange={setSelectedProfileName}
              >
                <SelectTrigger aria-label="Stage profile selector">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {stageProfiles.map((prof) => (
                    <SelectItem key={prof.name} value={prof.name}>
                      {prof.name} ({prof.modelsCount} · {formatBytes(prof.totalBytes)})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
        </div>
        {activeProfile ? (
          <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-3 text-xs space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <strong className="font-mono">{activeProfile.name}</strong>
                <Badge variant="blue">{activeProfile.modelsCount} models</Badge>
                <Badge variant="outline">{formatBytes(activeProfile.totalBytes)}</Badge>
              </div>
              <div className="flex flex-wrap gap-1">
                {activeProfile.groups.map((grp) => (
                  <Badge key={grp} variant="default">
                    {grp}
                  </Badge>
                ))}
              </div>
            </div>
            {activeProfile.models && activeProfile.models.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {activeProfile.models.map((spec) => (
                  <span
                    key={spec.id}
                    className="inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px]"
                  >
                    <span>{FRIENDLY_MODEL_TITLES[spec.id] ?? spec.saveAs}</span>
                    <span className="font-mono text-[10px] text-[var(--fg-muted)]">
                      {formatBytes(spec.bytes)}
                    </span>
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </Card>
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Eye className="h-4 w-4 text-[var(--fg-secondary)]" />
            <h3 className="text-xs font-semibold">
              {tx(locale, "视觉分析 ONNX 模型规格与就绪状态", "Vision ONNX Runtime Model Specs")}
            </h3>
            <Badge variant="outline">{visionSpecs.length}</Badge>
          </div>
        </div>
        <div className="grid gap-2.5 sm:grid-cols-2">
          {visionSpecs.map((spec) => (
            <div
              key={spec.key}
              className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-3 text-xs"
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <strong className="truncate">{spec.name}</strong>
                  <Badge variant={spec.installed ? "green" : "amber"}>
                    {spec.installed
                      ? tx(locale, "已安装", "Installed")
                      : tx(locale, "缺失", "Missing")}
                  </Badge>
                </div>
                <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]">
                  {spec.relPath} · {formatBytes(spec.sizeBytes)}
                </div>
              </div>
              <Button
                size="sm"
                variant={spec.installed ? "outline" : "primary"}
                disabled={busy}
                onClick={() =>
                  void onDownloadModel({
                    id: spec.key,
                    url: spec.url,
                    saveAs: spec.relPath,
                    expectedSha: spec.sha256,
                    expectedSize: spec.sizeBytes,
                    force: spec.installed,
                  })
                }
              >
                <Download className="h-3.5 w-3.5" />
                <span>{spec.installed ? tx(locale, "重下", "Re-fetch") : tx(locale, "下载", "Install")}</span>
              </Button>
            </div>
          ))}
        </div>
      </Card>
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-semibold">
              {tx(locale, "本地模型库存与断点续传 SHA-256 校验", "Model Inventory & Resumable SHA-256 Verification")}
            </h3>
            <Badge variant="outline">{filteredModels.length}</Badge>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void onScanInventory()}
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FolderSearch className="h-3.5 w-3.5" />}
            <span>{tx(locale, "扫描本地目录", "Scan Local Disk")}</span>
          </Button>
        </div>
        <div className="grid gap-2 sm:grid-cols-4 items-center">
          <SearchInput
            value={searchText}
            onValueChange={setSearchText}
            placeholder={tx(locale, "搜索模型 ID 或文件名…", "Search model ID or filename…")}
            aria-label="Search models"
          />
          <Select value={groupFilter} onValueChange={onGroupFilterChange}>
            <SelectTrigger aria-label="Filter model group">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {availableGroups.map((grp) => (
                <SelectItem key={grp} value={grp}>
                  {grp === "all" ? tx(locale, "全部分组", "All Groups") : grp}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={tierFilter} onValueChange={onTierFilterChange}>
            <SelectTrigger aria-label="Filter stage tier">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{tx(locale, "全部预热层级", "All Tiers")}</SelectItem>
              {STAGE_TIER_ORDER.map((tier) => (
                <SelectItem key={tier} value={tier}>
                  {formatTierLabel(tier, locale)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="flex items-center justify-end gap-2 text-xs text-[var(--fg-secondary)]">
            <span>{tx(locale, "仅显示已安装", "Installed Only")}</span>
            <Switch
              checked={installedOnly}
              aria-label="Show installed models only"
              onCheckedChange={onInstalledOnlyChange}
            />
          </div>
        </div>
        <div className="compute-models-table-wrap divide-y divide-[var(--border-hairline)]" role="list">
          {filteredModels.map((entry) => {
            const { spec } = entry;
            const displayName = FRIENDLY_MODEL_TITLES[spec.id] ?? spec.id;
            return (
              <div key={spec.id} role="listitem" className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 text-xs">
                <div className="min-w-[200px] flex-1">
                  <div className="font-medium">{displayName}</div>
                  <div className="font-mono text-[10px] text-[var(--fg-muted)]">{spec.dest}/{spec.saveAs}</div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={tierBadgeVariant(spec.tier)}>{formatTierLabel(spec.tier, locale)}</Badge>
                  <Badge variant="outline">{spec.group}</Badge>
                  <span className="font-mono text-[11px] text-[var(--fg-secondary)]">{formatBytes(spec.bytes)}</span>
                  <Badge variant={spec.installed ? "green" : "outline"}>
                    {spec.installed ? tx(locale, "已落盘", "Installed") : tx(locale, "未安装", "Not Installed")}
                  </Badge>
                  {spec.verified ? (
                    <Badge variant="blue"><CheckCircle2 className="mr-0.5 inline h-3 w-3" />SHA-256 OK</Badge>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    size="sm"
                    variant={spec.installed ? "outline" : "primary"}
                    disabled={busy}
                    onClick={() => void onDownloadModel({ id: spec.id, url: spec.url, dest: spec.dest, saveAs: spec.saveAs, expectedSha: spec.sha256, expectedSize: spec.bytes, force: spec.installed })}
                  >
                    <Download className="h-3 w-3" />
                    <span>{spec.installed ? tx(locale, "重新下载", "Re-download") : tx(locale, "断点下载", "Download")}</span>
                  </Button>
                  {spec.installed ? (
                    <>
                      <Button size="sm" variant="secondary" disabled={busy} onClick={() => void onVerifyModel(spec.id)}>
                        <ShieldCheck className="h-3 w-3" />
                        <span>{tx(locale, "校验 SHA-256", "Verify")}</span>
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        aria-label={`Delete model ${spec.id}`}
                        onClick={() => { setRemoveDiskFile(false); setDeleteTargetId(spec.id); }}
                      >
                        <Trash2 className="h-3 w-3 text-[var(--geist-red)]" />
                      </Button>
                    </>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </Card>
      <Dialog open={deleteTargetId !== null} onOpenChange={(open) => !open && setDeleteTargetId(null)}>
        <DialogContent className="max-w-sm space-y-3">
          <DialogHeader>
            <DialogTitle>{tx(locale, "移除模型条目", "Remove Model Entry")}</DialogTitle>
            <DialogDescription>
              {tx(
                locale,
                `确认移除模型 ${deleteTargetId ?? ""}？`,
                `Confirm removing model ${deleteTargetId ?? ""}?`,
              )}
            </DialogDescription>
          </DialogHeader>
          <label className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
            <input
              type="checkbox"
              checked={removeDiskFile}
              onChange={(e) => setRemoveDiskFile(e.currentTarget.checked)}
            />
            <span>{tx(locale, "同时从磁盘删除本地权重文件", "Also remove physical model file from disk")}</span>
          </label>
          <DialogFooter className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setDeleteTargetId(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => {
                const target = deleteTargetId;
                setDeleteTargetId(null);
                if (target) {
                  void onDeleteModel(target, removeDiskFile);
                }
              }}
            >
              {t("common.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
