import { useState } from "react";
import { Cloud, Play } from "lucide-react";
import type {
  ComputeColabUpInput,
  ModelEntry,
  StageProfileView,
  StageTier,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import {
  Button,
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
} from "../../ui";
import { ComputeStageProfileRow, DEFAULT_COLAB_STAGE_TIERS } from "./ComputeStageProfileRow";
import { COLAB_GPU_OPTIONS } from "./computeTypes";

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
    tiers: [...DEFAULT_COLAB_STAGE_TIERS] as StageTier[],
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
              stageTiers={form.tiers}
              stageInclude={form.include}
              stageDriveLoras={form.driveLoras}
              onSelectProfile={(profile) => setForm((prev) => ({ ...prev, profile }))}
              onChangeTiers={(tiers) => setForm((prev) => ({ ...prev, tiers }))}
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
                  tiers: form.tiers,
                  ...(form.include.length > 0 ? { include: form.include } : {}),
                  includeDriveLoras: form.driveLoras,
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
