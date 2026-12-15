import { Copy, History, Pin, RotateCcw, Sparkles } from "lucide-react";
import type { RunView } from "@comfy-workbench/protocol";
import type { WorkspaceTab } from "../../../infra/navigation";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  copyToClipboard,
} from "../../../ui";
import { useStudioText } from "../model/studioText";

function extractLatestRunSeed(run: RunView): number | null {
  const raw = run.params["seed"] ?? run.params["seedUsed"];
  return typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : null;
}

export interface StudioRunArchiveDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly latestRun: RunView | null;
  readonly onNavigateTab?: (tab: WorkspaceTab) => void;
  readonly onRestoreRun: (run: RunView) => void;
  readonly onPinSeed: (seed: number) => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

export function StudioRunArchiveDialog({
  open,
  onOpenChange,
  latestRun,
  onNavigateTab,
  onRestoreRun,
  onPinSeed,
  onNotify,
}: StudioRunArchiveDialogProps): React.JSX.Element {
  const { t } = useStudioText();
  const latestRunSeed = latestRun ? extractLatestRunSeed(latestRun) : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-[var(--geist-blue)]" />
            <span>{t("studio.runArchive")}</span>
          </DialogTitle>
        </DialogHeader>
        {latestRun ? (
          <div className="space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline" className="font-mono">
                  #{latestRun.submissionId.slice(0, 10)}
                </Badge>
                <Badge variant="outline">{latestRun.workflowId}</Badge>
                <Badge variant="default">{latestRun.instanceName}</Badge>
              </div>
              <div className="flex items-center gap-1.5">
                {onNavigateTab ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      onOpenChange(false);
                      onNavigateTab("runs");
                    }}
                  >
                    <History className="h-3.5 w-3.5" />
                    <span>{t("nav.history")}</span>
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    onOpenChange(false);
                    onRestoreRun(latestRun);
                  }}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{t("run.params.restore")}</span>
                </Button>
              </div>
            </div>

            {latestRunSeed !== null ? (
              <div className="studio-panel-card">
                <div className="flex items-center justify-between">
                  <span className="font-medium">{t("run.params.seedLabel")}</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      aria-label={t("run.params.copySeed")}
                      title={t("run.params.copySeed")}
                      onClick={() => {
                        void copyToClipboard(String(latestRunSeed));
                        onNotify(t("studio.copiedValue", { value: String(latestRunSeed) }));
                      }}
                      className="studio-icon-btn studio-icon-btn--tiny"
                    >
                      <Copy className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      aria-label={t("run.params.pinSeed")}
                      title={t("run.params.pinSeed")}
                      onClick={() => {
                        onPinSeed(latestRunSeed);
                        onNotify(t("studio.seedPinned", { seed: latestRunSeed }));
                      }}
                      className="studio-icon-btn studio-icon-btn--tiny text-[var(--geist-blue)]"
                    >
                      <Pin className="h-3 w-3" />
                    </button>
                  </div>
                </div>
                <div className="font-mono text-xs">{latestRunSeed}</div>
              </div>
            ) : null}

            <div className="space-y-1">
              <div className="studio-compiled-drawer__label">{t("studio.positivePrompt")}</div>
              <pre className="studio-compiled-drawer__pre">
                {latestRun.positive || t("studio.emptyText")}
              </pre>
            </div>
            {latestRun.negative ? (
              <div className="space-y-1">
                <div className="studio-compiled-drawer__label">{t("studio.negativePrompt")}</div>
                <pre className="studio-compiled-drawer__pre studio-compiled-drawer__pre--muted">
                  {latestRun.negative}
                </pre>
              </div>
            ) : null}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
