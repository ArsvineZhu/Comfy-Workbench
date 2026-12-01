import { onBeforeUnmount, onMounted, watch, type Ref } from "vue";
import { agentMode, registerAgentHost, type WorkspaceTab } from "../ax/agentBridge";
import { attachAxRelay, syncAxRelayMode } from "../ax/axRelay";
import { effectiveContent } from "../document/model";
import type { ApiError, ApiResult, DocumentStore, NodeLocator, Polarity, PromptBlock, PromptDocument, StoredWork } from "../document/types";
import { dumpYamlPrompt } from "../document/yamlPrompt";
import { useIntegrations } from "../integrations/useIntegrations";
import { libraryClient } from "../library/client";
import { applyTheme } from "../ui/theme";

export interface PanelAgentHostDeps {
  root: Ref<HTMLElement | undefined>;
  getStore: () => DocumentStore;
  getTab: () => WorkspaceTab;
  setTab: (next: WorkspaceTab) => void;
  getSide: () => Polarity;
  getBlocks: () => PromptBlock[];
  getActiveBlockId: () => string | null;
  getActiveGroupId: () => string | null;
  goTo: (address: NodeLocator) => void;
  save: () => Promise<ApiResult<StoredWork>>;
  report: (message: string, kind?: "info" | "success") => void;
}

export function downloadYamlPrompt(doc: PromptDocument): void {
  const blob = new Blob([dumpYamlPrompt(doc)], { type: "application/yaml;charset=utf-8" });
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = "prompt.prompt.yaml";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export async function downloadLibraryBundle(
  assetIds: string[],
  workIds: string[],
  onError: (error: ApiError | string) => void,
): Promise<void> {
  const result = await libraryClient.exportBundle(assetIds, workIds);
  if (!result.ok) {
    onError(result.error);
    return;
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify(result.data, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "prompt-ide-library.prompt-ide.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function usePanelAgentHost(deps: PanelAgentHostDeps): void {
  let unregisterAgent: (() => void) | undefined;
  let detachAxRelay: (() => void) | undefined;

  onMounted(() => {
    applyTheme(deps.root.value);
    unregisterAgent = registerAgentHost({
      getStore: deps.getStore,
      getTab: deps.getTab,
      setTab: deps.setTab,
      getSide: deps.getSide,
      getActiveBlockId: deps.getActiveBlockId,
      getActiveGroupId: deps.getActiveGroupId,
      selectGroup: (groupId, polarity) => {
        for (const block of deps.getBlocks()) {
          const group = effectiveContent(block).groups.find((g) => g.id === groupId);
          if (group) {
            deps.goTo({ kind: "lane", instanceId: block.id, groupId: group.id, polarity: polarity ?? deps.getSide() });
            return true;
          }
        }
        return false;
      },
      save: deps.save,
      getWorkflowTargets: () => useIntegrations(deps.getStore()).targets().map(({ key, role, label, target }) => ({
        key,
        role,
        label,
        expectedNodeType: target.expectedNodeType,
        inputName: target.inputName,
      })),
    });
    detachAxRelay = attachAxRelay({
      onAgentAction: (method, ok) => {
        if (ok) deps.report(`AX Agent 已执行操作 (${method})，可按 Ctrl+Z 撤销。`, "info");
      },
    });
  });

  watch(agentMode, (enabled) => syncAxRelayMode(enabled));

  onBeforeUnmount(() => {
    detachAxRelay?.();
    unregisterAgent?.();
  });
}
