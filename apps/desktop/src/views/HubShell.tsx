import { Cloud, Eye, History, Sparkles } from "lucide-react";
import type { ComputeStatusSummary } from "@/api/compute";
import type { VisionSource } from "@/api/vision";
import type {
  HubTab,
  JobSnapshot,
  JobSummary,
  StudioSettings,
  SystemInfo,
} from "@/api/system";
import { Sidebar } from "@/components/ui/sidebar";
import { WorkspaceLoading } from "@/components/WorkspaceLoading";
import { useWorkspaceModule } from "@/hooks/useWorkspaceModule";
import { I18nProvider, type MessageKey, useI18n } from "@/i18n";
import { hubCatalog } from "@/i18n/hubCatalog";
import { DEFAULT_COMPUTE } from "@/lib/settings";
import { cn } from "@/lib/utils";
import type { StudioInboundDraft } from "@/studio/contracts/document";

const loadComputeView = () => import("./ComputeView");
const loadLoraView = () => import("./LoraView");
const loadRunHistoryView = () => import("./RunHistoryView");
const loadVisionView = () => import("./VisionView");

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
  computeStatus: ComputeStatusSummary | null;
  activeInstanceUrl?: string;
  onSelectInstance?: (url: string | null) => void;
  inboundVisionSha: string | null;
  onConsumeVisionSelection: () => void;
  onSendToVision: (source: VisionSource) => Promise<boolean>;
  sendingToVision: boolean;
  activeJob: JobSnapshot | null;
  onSelectTab: (tab: HubTab) => void;
  onSendDraftToStudio: (draft: Omit<StudioInboundDraft, "id">) => void;
  onUpdateSettings: (patch: Partial<StudioSettings>) => Promise<void>;
  onStartJob: (job: JobSummary) => void;
  onOpenConsole: () => void;
  onRefreshAll: () => Promise<void>;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

export function HubShell(props: HubShellProps) {
  const { locale } = useI18n();
  return (
    <I18nProvider locale={locale} messages={hubCatalog}>
      <HubWorkspace {...props} />
    </I18nProvider>
  );
}

function HubWorkspace({
  hubTab,
  isVisible = true,
  sidebarOpen,
  systemInfo,
  computeStatus,
  activeInstanceUrl,
  onSelectInstance,
  inboundVisionSha,
  onConsumeVisionSelection,
  onSendToVision,
  sendingToVision,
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
  const VisionView = useWorkspaceModule(loadVisionView, hubTab === "vision")?.VisionView;
  const RunHistoryView = useWorkspaceModule(loadRunHistoryView, hubTab === "history")?.RunHistoryView;
  const LoraView = useWorkspaceModule(loadLoraView, hubTab === "lora")?.LoraView;
  const ComputeView = useWorkspaceModule(loadComputeView, hubTab === "compute")?.ComputeView;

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

      <main key={hubTab} className="motion-view flex flex-1 flex-col min-w-0 min-h-0 overflow-y-auto p-4 sm:p-5">
        {hubTab === "vision" && VisionView ? (
          <VisionView
            isActive={isVisible && hubTab === "vision"}
            activeInstanceUrl={activeInstanceUrl}
            inboundSha={inboundVisionSha}
            onConsumeInboundSha={onConsumeVisionSelection}
            onSendToVision={onSendToVision}
            sendingToVision={sendingToVision}
            defaultVisionCompute={systemInfo?.settings.visionCompute ?? DEFAULT_COMPUTE.visionCompute}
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
        ) : hubTab === "history" && RunHistoryView ? (
          <RunHistoryView
            isActive={isVisible && hubTab === "history"}
            onSendToVision={onSendToVision}
            sendingToVision={sendingToVision}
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
        ) : hubTab === "lora" && LoraView ? (
          <LoraView
            isActive={isVisible}
            visionCompute={systemInfo?.settings.visionCompute ?? DEFAULT_COMPUTE.visionCompute}
            defaultGpu={systemInfo?.settings.defaultGpu ?? DEFAULT_COMPUTE.defaultGpu}
            activeJob={activeJob}
            onStartJob={onStartJob}
            onOpenConsole={onOpenConsole}
            onNotify={onNotify}
          />
        ) : hubTab === "compute" && ComputeView ? (
          <ComputeView
            status={computeStatus}
            settings={systemInfo?.settings ?? null}
            activeInstanceUrl={activeInstanceUrl}
            activeJob={activeJob}
            onSelectInstance={onSelectInstance}
            onRefreshStatus={onRefreshAll}
            onUpdateSettings={onUpdateSettings}
            onStartJob={onStartJob}
            onOpenConsole={onOpenConsole}
            onNotify={onNotify}
          />
        ) : <WorkspaceLoading />}
      </main>
    </div>
  );
}
