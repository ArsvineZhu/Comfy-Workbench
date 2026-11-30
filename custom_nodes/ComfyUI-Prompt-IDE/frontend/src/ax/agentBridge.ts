import { ref } from "vue";
import { compileDocument, documentDiagnostics } from "../document/compile";
import { effectiveContent } from "../document/model";
import { openFrozenDocument } from "../document/registry";
import { dumpYamlPrompt, loadYamlPrompt } from "../document/yamlPrompt";
import type {
  ApiResult, DocumentDiagnostic, DocumentStore, EditCommand, EditResult, EditorBinding,
  HistoryResult, NodeLocator, Polarity, StoredWork,
} from "../document/types";

export type WorkspaceTab = "editor" | "search" | "assets" | "history";

export interface AgentWorkflowTargetSummary {
  key: string;
  role: string;
  label: string;
  expectedNodeType: string;
  inputName: string;
}

export interface AgentGroupSummary {
  id: string;
  blockId: string;
  blockLabel: string;
  title: string;
  note?: string;
  enabled: boolean;
  locked: boolean;
  positive: string;
  negative: string;
  tokenCount: number;
}

export interface AgentStateSnapshot {
  workId: string;
  title: string;
  dirty: boolean;
  tab: WorkspaceTab;
  agentMode: boolean;
  binding: EditorBinding;
  positive: string;
  negative: string;
  activeBlockId: string | null;
  activeGroupId: string | null;
  side: Polarity;
  diagnostics: Array<{ code: DocumentDiagnostic["code"]; severity: DocumentDiagnostic["severity"]; message: string }>;
  groups: AgentGroupSummary[];
  selection: NodeLocator | null;
  workflowTargets: AgentWorkflowTargetSummary[];
}

export interface AgentBridgeHost {
  getStore: () => DocumentStore;
  getTab: () => WorkspaceTab;
  setTab: (tab: WorkspaceTab) => void;
  getSide: () => Polarity;
  getActiveBlockId: () => string | null;
  getActiveGroupId: () => string | null;
  selectGroup: (groupId: string, polarity?: Polarity) => boolean;
  save: () => Promise<ApiResult<StoredWork>>;
  getWorkflowTargets?: () => AgentWorkflowTargetSummary[];
}

export interface PromptIDEAgentAPI {
  describe(): {
    name: string;
    version: string;
    agentMode: boolean;
    tabs: readonly WorkspaceTab[];
    shortcuts: Record<string, string>;
    capabilities: readonly string[];
  };
  getState(): AgentStateSnapshot | null;
  setAgentMode(enabled: boolean): boolean;
  setTab(tab: WorkspaceTab): boolean;
  selectGroup(groupId: string, polarity?: Polarity): boolean;
  dispatch(command: EditCommand): EditResult;
  undo(): HistoryResult;
  redo(): HistoryResult;
  save(): Promise<ApiResult<StoredWork>>;
  exportYaml(): string | null;
  importYaml(yamlText: string, mode?: "replace" | "new"): EditResult | { ok: true; workId: string } | { ok: false; error: string };
}

const STORAGE_KEY = "prompt-ide:agent-mode";

function initialAgentMode(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("agent") === "1") return true;
    return window.localStorage?.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export const agentMode = ref<boolean>(initialAgentMode());

export function setAgentMode(enabled: boolean): boolean {
  agentMode.value = Boolean(enabled);
  if (typeof window !== "undefined") {
    try {
      window.localStorage?.setItem(STORAGE_KEY, agentMode.value ? "1" : "0");
    } catch {
      // Storage may be restricted in sandboxed contexts.
    }
  }
  return agentMode.value;
}

let activeHost: AgentBridgeHost | null = null;

export function buildAgentState(host: AgentBridgeHost): AgentStateSnapshot {
  const store = host.getStore();
  const { session } = store;
  const doc = session.document;
  const groups: AgentGroupSummary[] = [];

  for (const block of doc.blocks) {
    const blockLabel = block.label || (block.kind === "asset" ? block.pinned.asset.title : "本地分组");
    for (const group of effectiveContent(block).groups) {
      const compiled = compileDocument({
        kind: "prompt-ide.document",
        id: doc.id,
        title: doc.title,
        references: [],
        blockSeparator: { positive: ", ", negative: ", " },
        blocks: [{
          id: block.id,
          kind: "local",
          label: null,
          slot: null,
          enabled: true,
          locked: false,
          before: { positive: null, negative: null },
          content: {
            groupSeparator: { positive: ", ", negative: ", " },
            groups: [{ ...group, enabled: true }],
          },
        }],
      });
      const tokenCount = (["positive", "negative"] as const).reduce((count, side) =>
        count + group.lanes[side].runs.reduce((acc, run) => acc + (run.kind === "tokens" ? run.items.length : 0), 0), 0);
      groups.push({
        id: group.id,
        blockId: block.id,
        blockLabel,
        title: group.title,
        ...(group.note ? { note: group.note } : {}),
        enabled: block.enabled && group.enabled,
        locked: block.locked || group.locked,
        positive: compiled.positive,
        negative: compiled.negative,
        tokenCount,
      });
    }
  }

  return {
    workId: doc.id,
    title: doc.title,
    dirty: session.dirty,
    tab: host.getTab(),
    agentMode: agentMode.value,
    binding: session.binding,
    positive: session.frozen.positive,
    negative: session.frozen.negative,
    activeBlockId: host.getActiveBlockId(),
    activeGroupId: host.getActiveGroupId(),
    side: host.getSide(),
    diagnostics: documentDiagnostics(session.frozen).map(({ code, severity, message }) => ({ code, severity, message })),
    groups,
    selection: session.selection.target,
    workflowTargets: host.getWorkflowTargets?.() ?? [],
  };
}

export function createAgentApi(getHost: () => AgentBridgeHost | null): PromptIDEAgentAPI {
  return {
    describe() {
      return {
        name: "ComfyUI Prompt IDE",
        version: "2.0.0",
        agentMode: agentMode.value,
        tabs: ["editor", "search", "assets", "history"],
        shortcuts: {
          save: "Ctrl/Cmd+S",
          undo: "Ctrl/Cmd+Z",
          redo: "Ctrl/Cmd+Shift+Z",
          search: "Ctrl/Cmd+K",
          generate: "Ctrl/Cmd+Enter",
          openEditor: "Ctrl/Cmd+Alt+P",
        },
        capabilities: [
          "getState",
          "dispatch",
          "undo",
          "redo",
          "save",
          "exportYaml",
          "importYaml",
          "setTab",
          "selectGroup",
          "setAgentMode",
        ],
      };
    },
    getState() {
      const host = getHost();
      return host ? buildAgentState(host) : null;
    },
    setAgentMode(enabled) {
      return setAgentMode(enabled);
    },
    setTab(tab) {
      const host = getHost();
      if (!host) return false;
      host.setTab(tab);
      return true;
    },
    selectGroup(groupId, polarity) {
      const host = getHost();
      return host ? host.selectGroup(groupId, polarity) : false;
    },
    dispatch(command) {
      const host = getHost();
      if (!host) return { ok: false, reason: { code: "TARGET_MISSING", message: "没有活跃的编辑器会话。", targets: [] } };
      return host.getStore().dispatch(command);
    },
    undo() {
      const host = getHost();
      if (!host) return { ok: false, reason: { code: "TARGET_MISSING", message: "没有活跃的编辑器会话。", targets: [] } };
      return host.getStore().undo();
    },
    redo() {
      const host = getHost();
      if (!host) return { ok: false, reason: { code: "TARGET_MISSING", message: "没有活跃的编辑器会话。", targets: [] } };
      return host.getStore().redo();
    },
    async save() {
      const host = getHost();
      if (!host) return { ok: false, error: { code: "NO_ACTIVE_STORE", message: "没有活跃的编辑器会话。", retryable: false } };
      return host.save();
    },
    exportYaml() {
      const host = getHost();
      if (!host) return null;
      return dumpYamlPrompt(host.getStore().session.document);
    },
    importYaml(yamlText, mode = "replace") {
      const host = getHost();
      if (!host) return { ok: false, error: "没有活跃的编辑器会话。" };
      try {
        const freeze = loadYamlPrompt(yamlText, "agent-import.yaml");
        const store = host.getStore();
        if (mode === "new") {
          const next = openFrozenDocument(freeze, "workflow", store.session.binding);
          return { ok: true, workId: next.session.document.id };
        }
        return store.restoreSnapshot(freeze);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

declare global {
  interface Window {
    __PROMPT_IDE_AGENT__?: PromptIDEAgentAPI;
  }
}

export function registerAgentHost(host: AgentBridgeHost): () => void {
  activeHost = host;
  if (typeof window !== "undefined") {
    window.__PROMPT_IDE_AGENT__ ??= createAgentApi(() => activeHost);
  }
  return () => {
    if (activeHost === host) activeHost = null;
  };
}
