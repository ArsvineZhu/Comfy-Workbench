import { Cloud, Eye, History, Sparkles } from "lucide-react";
import type { ComputeStatus } from "@/api/compute";
import type {
  HubTab,
  JobSnapshot,
  StudioSettings,
  SystemInfo,
} from "@/api/system";
import { Sidebar } from "@/components/ui/sidebar";
import { type MessageKey, useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import type { StudioInboundDraft } from "@/studio/contracts/document";
import { ComputeView } from "@/views/ComputeView";
import { LoraView } from "@/views/LoraView";
import { RunHistoryView } from "@/views/RunHistoryView";
import { VisionView } from "@/views/VisionView";

const HUB_ITEMS: Array<{ id: HubTab; labelKey: MessageKey; icon: typeof Eye }> = [
  { id: "vision", labelKey: "nav.vision", icon: Eye },
  { id: "history", labelKey: "nav.history", icon: History },
  { id: "lora", labelKey: "nav.lora", icon: Sparkles },
  { id: "compute", labelKey: "nav.compute", icon: Cloud },
];

interface HubShellProps {
  hubTab: HubTab;
  isVisible?: boolean;
  sidebarOpen: boolean;
  systemInfo: SystemInfo | null;
  computeStatus: ComputeStatus | null;
  activeJob: JobSnapshot | null;
  onSelectTab: (tab: HubTab) => void;
  onSendDraftToStudio: (draft: Omit<StudioInboundDraft, "id">) => void;
  onUpdateSettings: (patch: Partial<StudioSettings>) => Promise<void>;
  onStartJob: (job: JobSnapshot) => void;
  onOpenConsole: () => void;
  onRefreshAll: () => Promise<void>;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

export function HubShell({
  hubTab,
  isVisible = true,
  sidebarOpen,
  systemInfo,
  computeStatus,
  activeJob,
  onSelectTab,
  onSendDraftToStudio,
  onUpdateSettings,
  onStartJob,
  onOpenConsole,
  onRefreshAll,
  onNotify,
}: HubShellProps) {
  const { t } = useI18n();

  return (
    <div className="flex flex-1 min-h-0 overflow-hidden">
      <Sidebar open={sidebarOpen} width={212}>
        <div className="px-3 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
          {t("space.hub")}
        </div>
        <nav className="flex-1 space-y-0.5 px-2 py-1 overflow-y-auto">
          {HUB_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = hubTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer",
                  active
                    ? "bg-[var(--sidebar-active)] text-[var(--geist-blue)]"
                    : "text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)]",
                )}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                <span className="truncate">{t(item.labelKey)}</span>
              </button>
            );
          })}
        </nav>
      </Sidebar>

      <main className="flex flex-1 flex-col min-w-0 min-h-0 overflow-y-auto p-4 sm:p-5">
        {hubTab === "vision" ? (
          <VisionView
            isActive={isVisible && hubTab === "vision"}
            defaultVisionCompute={systemInfo?.settings.visionCompute ?? "auto"}
            onSendToStudio={(tags) =>
              onSendDraftToStudio({
                title: t("vision.sendDraftTitle"),
                positive: tags,
                negative: "",
                source: "vision",
              })
            }
            onNotify={onNotify}
          />
        ) : hubTab === "history" ? (
          <RunHistoryView
            isActive={isVisible && hubTab === "history"}
            onOpenInStudio={(payload) =>
              onSendDraftToStudio({
                title: payload.title,
                positive: payload.positive,
                negative: payload.negative,
                workflowName: payload.workflowId || null,
                overrides: payload.overrides,
                inputAssets: payload.inputAssets,
                seedUsed: payload.seedUsed,
                batchSize: payload.batchSize,
                collectionId: payload.collectionId ?? null,
                sceneId: payload.sceneId ?? null,
                source: "history",
              })
            }
            onNotify={onNotify}
          />
        ) : hubTab === "lora" ? (
          <LoraView
            instances={computeStatus?.instances ?? []}
            visionCompute={systemInfo?.settings.visionCompute ?? "auto"}
            defaultGpu={systemInfo?.settings.defaultGpu ?? "A100"}
            activeJob={activeJob}
            onStartJob={onStartJob}
            onOpenConsole={onOpenConsole}
            onNotify={onNotify}
          />
        ) : (
          <ComputeView
            status={computeStatus}
            activeJob={activeJob}
            onRefreshStatus={onRefreshAll}
            onUpdateSettings={onUpdateSettings}
            onStartJob={onStartJob}
            onOpenConsole={onOpenConsole}
            onNotify={onNotify}
          />
        )}
      </main>
    </div>
  );
}
