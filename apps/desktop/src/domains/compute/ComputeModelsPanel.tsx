import { useMemo, useState } from "react";
import {
  CheckCircle2,
  Download,
  FolderSearch,
  HardDrive,
  HardDriveDownload,
  Layers,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import type {
  ComputeColabStageInput,
  JobView,
  ModelEntry,
  StageProfileView,
  StageTier,
  VisionModelSpec,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  SearchInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  formatBinaryBytes,
} from "../../ui";
import { ComputeStageProfileRow, DEFAULT_COLAB_STAGE_TIERS } from "./ComputeStageProfileRow";
import {
  FRIENDLY_MODEL_TITLES,
  STAGE_TIER_ORDER,
  formatTierLabel,
  tierBadgeVariant,
} from "./computeTypes";

export interface ComputeModelsPanelProps {
  readonly models: readonly ModelEntry[];
  readonly stageProfiles: readonly StageProfileView[];
  readonly visionSpecs: readonly VisionModelSpec[];
  readonly downloadingJobs?: Readonly<Record<string, JobView>>;
  readonly busy: boolean;
  readonly onScanModels: () => Promise<void>;
  readonly onVerifyModel: (id: string) => Promise<void>;
  readonly onDownloadModel: (id: string, force: boolean) => Promise<void>;
  readonly onDeleteModel: (id: string, removeFile: boolean) => Promise<void>;
  readonly onStageColabProfile: (input: ComputeColabStageInput) => Promise<void>;
}

function downloadPercent(job: JobView | undefined): number | null {
  if (!job?.progress || job.progress.total <= 0) return null;
  return Math.min(100, Math.round((job.progress.step / job.progress.total) * 100));
}

export function ComputeModelsPanel({
  models,
  stageProfiles,
  visionSpecs,
  downloadingJobs = {},
  busy,
  onScanModels,
  onVerifyModel,
  onDownloadModel,
  onDeleteModel,
  onStageColabProfile,
}: ComputeModelsPanelProps) {
  const { t } = useI18n();
  const [searchText, setSearchText] = useState("");
  const [groupFilter, setGroupFilter] = useState("all");
  const [tierFilter, setTierFilter] = useState<"all" | StageTier>("all");
  const [installedOnly, setInstalledOnly] = useState(false);
  const [stageState, setStageState] = useState({
    profile: "wai",
    tiers: [...DEFAULT_COLAB_STAGE_TIERS] as StageTier[],
    include: [] as string[],
    driveLoras: false,
  });
  const [deleteTarget, setDeleteTarget] = useState<{
    entry: ModelEntry | null;
    removeFile: boolean;
  }>({ entry: null, removeFile: false });

  const groups = useMemo(() => {
    const uniq = new Set<string>();
    for (const item of models) {
      if (item.spec.group) uniq.add(item.spec.group);
    }
    return ["all", ...Array.from(uniq).sort()];
  }, [models]);

  const filteredModels = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return models.filter(({ spec }) => {
      if (installedOnly && !spec.installed) return false;
      if (groupFilter !== "all" && spec.group !== groupFilter) return false;
      if (tierFilter !== "all" && spec.tier !== tierFilter) return false;
      if (q) {
        const friendly = (FRIENDLY_MODEL_TITLES[spec.id] ?? "").toLowerCase();
        return (
          spec.id.toLowerCase().includes(q) ||
          spec.saveAs.toLowerCase().includes(q) ||
          friendly.includes(q)
        );
      }
      return true;
    });
  }, [groupFilter, installedOnly, models, searchText, tierFilter]);

  return (
    <div className="space-y-3">
      <Card>
        <CardHeader className="pb-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-xs">
              <Layers className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
              <span>{t("compute.stageProfile")}</span>
            </CardTitle>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void onStageColabProfile({
                  stageProfile: stageState.profile,
                  tiers: stageState.tiers,
                  ...(stageState.include.length > 0 ? { include: stageState.include } : {}),
                  includeDriveLoras: stageState.driveLoras,
                })
              }
            >
              <HardDriveDownload className="h-3.5 w-3.5" />
              <span>{t("compute.modelsStageNow")}</span>
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          <ComputeStageProfileRow
            profiles={stageProfiles}
            models={models}
            profile={stageState.profile}
            stageTiers={stageState.tiers}
            stageInclude={stageState.include}
            stageDriveLoras={stageState.driveLoras}
            onSelectProfile={(profile) => setStageState((prev) => ({ ...prev, profile }))}
            onChangeTiers={(tiers) => setStageState((prev) => ({ ...prev, tiers }))}
            onChangeInclude={(include) => setStageState((prev) => ({ ...prev, include }))}
            onChangeDriveLoras={(driveLoras) => setStageState((prev) => ({ ...prev, driveLoras }))}
          />
        </CardContent>
      </Card>

      {visionSpecs.length > 0 ? (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-xs">{t("env.visionModelsTitle")}</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
            {visionSpecs.map((vs) => {
              const dlJob = downloadingJobs[vs.key];
              const pct = downloadPercent(dlJob);
              return (
                <div
                  key={vs.key}
                  className="flex flex-col justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">{vs.name}</span>
                    {dlJob ? (
                      <Badge variant="blue">
                        {pct !== null
                          ? t("compute.downloadingPct", { pct })
                          : t("env.modelDownloading")}
                      </Badge>
                    ) : (
                      <Badge variant={vs.installed ? "green" : "amber"}>
                        {vs.installed ? t("env.modelInstalled") : t("env.modelPending")}
                      </Badge>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--fg-muted)]">
                    <span className="font-mono">
                      {vs.sizeBytes > 0 ? formatBinaryBytes(vs.sizeBytes) : "—"}
                    </span>
                    <Button
                      size="sm"
                      variant={vs.installed ? "ghost" : "outline"}
                      disabled={busy || Boolean(dlJob)}
                      onClick={() => void onDownloadModel(vs.key, vs.installed)}
                    >
                      <Download className="h-3 w-3" />
                      <span>{vs.installed ? t("compute.redownload") : t("env.modelDownload")}</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-xs">
              <HardDrive className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
              <span>{t("compute.modelsInventory")}</span>
              <Badge variant="outline">{filteredModels.length}</Badge>
            </CardTitle>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => void onScanModels()}
            >
              <FolderSearch className="h-3.5 w-3.5" />
              <span>{t("compute.modelsScan")}</span>
            </Button>
          </div>
        </CardHeader>

        <CardContent className="space-y-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput
              value={searchText}
              onValueChange={setSearchText}
              placeholder={t("compute.modelsSearch")}
              aria-label={t("compute.modelsSearch")}
              className="min-w-[200px] flex-1"
            />
            <Select value={groupFilter} onValueChange={setGroupFilter}>
              <SelectTrigger aria-label={t("compute.modelsFilterGroup")} className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {groups.map((grp) => (
                  <SelectItem key={grp} value={grp}>
                    {grp === "all" ? t("compute.modelsAllGroups") : grp}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={tierFilter}
              onValueChange={(val) => setTierFilter(val as "all" | StageTier)}
            >
              <SelectTrigger aria-label={t("compute.modelsFilterTier")} className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("compute.modelsAllTiers")}</SelectItem>
                {STAGE_TIER_ORDER.map((tier) => (
                  <SelectItem key={tier} value={tier}>
                    {formatTierLabel(tier, t)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="inline-flex items-center gap-1.5 text-[var(--fg-secondary)]">
              <Switch
                checked={installedOnly}
                onCheckedChange={setInstalledOnly}
                aria-label={t("compute.modelsInstalledOnly")}
              />
              <span>{t("compute.modelsInstalledOnly")}</span>
            </div>
          </div>

          <div className="compute-models-table-wrap">
            <table className="compute-models-table">
              <thead>
                <tr>
                  <th>{t("compute.colModel")}</th>
                  <th>{t("compute.stageProfile")}</th>
                  <th>{t("compute.colSize")}</th>
                  <th>{t("compute.colIntegrity")}</th>
                  <th className="text-right">{t("compute.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {filteredModels.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-[var(--fg-muted)]">
                      {t("env.noModels")}
                    </td>
                  </tr>
                ) : (
                  filteredModels.map((entry) => {
                    const { spec } = entry;
                    const friendly = FRIENDLY_MODEL_TITLES[spec.id];
                    return (
                      <tr key={spec.id}>
                        <td>
                          <div className="font-medium text-[var(--fg-primary)]">
                            {friendly ?? spec.saveAs}
                          </div>
                          <div className="font-mono text-[11px] text-[var(--fg-muted)]">
                            {spec.id} · {spec.saveAs}
                          </div>
                        </td>
                        <td aria-label={spec.group}>
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant="outline">{spec.group}</Badge>
                            <Badge variant={tierBadgeVariant(spec.tier)}>
                              {formatTierLabel(spec.tier, t)}
                            </Badge>
                          </div>
                        </td>
                        <td className="font-mono whitespace-nowrap">
                          {spec.bytes > 0 ? formatBinaryBytes(spec.bytes) : "—"}
                        </td>
                        <td>
                          <div className="flex flex-wrap items-center gap-1">
                            {downloadingJobs[spec.id] ? (
                              <Badge variant="blue">
                                {downloadPercent(downloadingJobs[spec.id]) !== null
                                  ? t("compute.downloadingPct", {
                                      pct: downloadPercent(downloadingJobs[spec.id])!,
                                    })
                                  : t("env.modelDownloading")}
                              </Badge>
                            ) : (
                              <Badge variant={spec.installed ? "green" : "outline"}>
                                {spec.installed ? t("env.modelInstalled") : t("env.modelPending")}
                              </Badge>
                            )}
                            {spec.verified ? (
                              <Badge variant="blue">
                                <CheckCircle2 className="mr-0.5 inline h-3 w-3" />
                                {t("compute.sha256Verified")}
                              </Badge>
                            ) : null}
                          </div>
                        </td>
                        <td>
                          <div className="flex items-center justify-end gap-1">
                            <Button
                              size="sm"
                              variant={spec.installed ? "ghost" : "primary"}
                              disabled={busy || Boolean(downloadingJobs[spec.id])}
                              onClick={() => void onDownloadModel(spec.id, spec.installed)}
                            >
                              <Download className="h-3 w-3" />
                              <span>
                                {spec.installed ? t("compute.redownload") : t("env.modelDownload")}
                              </span>
                            </Button>
                            {spec.installed ? (
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={busy}
                                onClick={() => void onVerifyModel(spec.id)}
                              >
                                <ShieldCheck className="h-3 w-3" />
                                <span>{t("env.modelVerify")}</span>
                              </Button>
                            ) : null}
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              aria-label={t("common.delete")}
                              onClick={() => setDeleteTarget({ entry, removeFile: false })}
                            >
                              <Trash2 className="h-3.5 w-3.5 text-[var(--geist-red)]" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <Dialog
        open={deleteTarget.entry !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget({ entry: null, removeFile: false });
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("common.delete")}</DialogTitle>
            <DialogDescription>{deleteTarget.entry?.spec.saveAs ?? ""}</DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
            <Switch
              checked={deleteTarget.removeFile}
              onCheckedChange={(removeFile) => setDeleteTarget((prev) => ({ ...prev, removeFile }))}
              aria-label={t("compute.modelsDeleteDisk")}
            />
            <span>{t("compute.modelsDeleteDisk")}</span>
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setDeleteTarget({ entry: null, removeFile: false })}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (!deleteTarget.entry) return;
                const id = deleteTarget.entry.spec.id;
                const withDisk = deleteTarget.removeFile;
                setDeleteTarget({ entry: null, removeFile: false });
                void onDeleteModel(id, withDisk);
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
