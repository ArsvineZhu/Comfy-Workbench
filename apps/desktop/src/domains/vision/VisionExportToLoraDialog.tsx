import type { LoraProjectSummary } from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../ui";

export interface VisionExportToLoraDialogProps {
  readonly open: boolean;
  readonly activeSha: string | null;
  readonly projects: readonly LoraProjectSummary[];
  readonly selectedProject: string;
  readonly groupFolder: string;
  readonly pending: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onProjectChange: (project: string) => void;
  readonly onGroupChange: (group: string) => void;
  readonly onConfirm: () => void;
}

export function VisionExportToLoraDialog({
  open,
  activeSha,
  projects,
  selectedProject,
  groupFolder,
  pending,
  onOpenChange,
  onProjectChange,
  onGroupChange,
  onConfirm,
}: VisionExportToLoraDialogProps) {
  const { t } = useI18n();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("vision.loraDialog.title")}</DialogTitle>
        </DialogHeader>
        <div className="space-y-2.5 text-xs">
          <div className="space-y-1">
            <span className="text-[var(--fg-secondary)]">{t("vision.loraDialog.project")}</span>
            <Select value={selectedProject} onValueChange={onProjectChange}>
              <SelectTrigger aria-label={t("vision.loraDialog.project")}>
                <SelectValue placeholder={t("vision.loraDialog.projectPlaceholder")} />
              </SelectTrigger>
              <SelectContent>
                {projects.map((proj) => (
                  <SelectItem key={proj.name} value={proj.name}>
                    {proj.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <span className="text-[var(--fg-secondary)]">{t("vision.loraDialog.group")}</span>
            <Input
              value={groupFolder}
              onChange={(e) => onGroupChange(e.currentTarget.value)}
              aria-label={t("vision.loraDialog.group")}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={!activeSha || !selectedProject || pending}
            onClick={onConfirm}
          >
            {t("vision.loraDialog.confirmAdd")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
