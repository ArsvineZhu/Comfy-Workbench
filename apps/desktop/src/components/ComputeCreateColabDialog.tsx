import { useEffect, useRef, useState } from "react";
import { Cloud, Loader2, Play } from "lucide-react";
import type { StageCatalog } from "@comfy-workbench/protocol";
import type { GpuPreset, StudioSettings } from "@/api/system";
import { ComputeStageProfileRow } from "@/components/ComputeStageProfileRow";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useI18n } from "@/i18n";
import { FALLBACK_GPU_OPTIONS } from "@/lib/appearance";

interface ComputeCreateColabDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  stageCatalog: StageCatalog | undefined;
  initialGpu: GpuPreset;
  profile: string;
  stageInclude: string[];
  stageDriveLoras: boolean;
  isBusy: boolean;
  onChangeProfile: (profile: string) => void;
  onChangeInclude: (include: string[]) => void;
  onChangeDriveLoras: (enabled: boolean) => void;
  onUpdateSettings: (patch: Partial<StudioSettings>) => Promise<void>;
  onLaunch: (gpu: GpuPreset, session: string) => void;
}

export function ComputeCreateColabDialog({
  open,
  onOpenChange,
  stageCatalog,
  initialGpu,
  profile,
  stageInclude,
  stageDriveLoras,
  isBusy,
  onChangeProfile,
  onChangeInclude,
  onChangeDriveLoras,
  onUpdateSettings,
  onLaunch,
}: ComputeCreateColabDialogProps) {
  const { t } = useI18n();
  const [gpu, setGpu] = useState<GpuPreset>(initialGpu);
  const [sessionName, setSessionName] = useState(`comfy-${initialGpu.toLowerCase()}`);
  const customSessionRef = useRef(false);

  useEffect(() => {
    if (open) {
      setGpu(initialGpu);
      if (!customSessionRef.current) {
        setSessionName(`comfy-${initialGpu.toLowerCase()}`);
      }
    } else {
      customSessionRef.current = false;
    }
  }, [initialGpu, open]);

  const effectiveSession = sessionName.trim() || `comfy-${gpu.toLowerCase()}`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl" aria-describedby={undefined}>
        <DialogTitle className="flex items-center gap-2">
          <Cloud className="h-4 w-4 text-[var(--geist-blue)]" />
          <span>{t("compute.createColabTitle")}</span>
        </DialogTitle>
        <DialogDescription className="mt-1">{t("compute.createColabDesc")}</DialogDescription>

        <div className="mt-3 space-y-3">
          <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]">
            <div className="flex items-center justify-between gap-4 px-3 py-2">
              <span className="text-xs text-[var(--fg-secondary)]">{t("compute.gpuSpec")}</span>
              <div className="w-44">
                <Select
                  value={gpu}
                  onValueChange={(val) => {
                    const next = val as GpuPreset;
                    setGpu(next);
                    if (!customSessionRef.current) {
                      setSessionName(`comfy-${next.toLowerCase()}`);
                    }
                    void onUpdateSettings({ defaultGpu: next });
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {FALLBACK_GPU_OPTIONS.map((option) => (
                      <SelectItem key={option} value={option}>
                        NVIDIA {option}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="flex items-center justify-between gap-4 px-3 py-2">
              <span className="text-xs text-[var(--fg-secondary)]">{t("compute.sessionName")}</span>
              <Input
                value={sessionName}
                onChange={(e) => {
                  customSessionRef.current = true;
                  setSessionName(e.target.value);
                }}
                placeholder={`comfy-${gpu.toLowerCase()}`}
                className="w-44"
              />
            </div>

            <ComputeStageProfileRow
              catalog={stageCatalog}
              profile={profile}
              stageInclude={stageInclude}
              stageDriveLoras={stageDriveLoras}
              onSelectProfile={onChangeProfile}
              onChangeInclude={onChangeInclude}
              onChangeDriveLoras={onChangeDriveLoras}
            />
          </div>

          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={isBusy}
              onClick={() => {
                onOpenChange(false);
                onLaunch(gpu, effectiveSession);
              }}
            >
              {isBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              {t("compute.createColabSubmit")}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
