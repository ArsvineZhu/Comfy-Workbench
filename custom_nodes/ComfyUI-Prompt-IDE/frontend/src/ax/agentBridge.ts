import { ref } from "vue";
import { compileDocument, documentDiagnostics } from "../document/compile";
import { openFrozenDocument } from "../document/registry";
import { loadYamlPrompt } from "../document/yamlPrompt";
import type {
  ApiResult, DocumentDiagnostic, DocumentStore, EditCommand, EditResult, EditorBinding,
  HistoryResult, NodeLocator, Polarity, StoredWork,
} from "../document/types";
import { type AxNsfwCatalog, EMPTY_NSFW_CATALOG } from "./nsfwCatalog";
import {
  REDACTED_IMAGE_TOKEN,
  type AxAccessMode,
  type AxRedactionRules,
  type CompiledRedactionMatcher,
  compileRedactionMatcher,
  hasAnyRedactedContent,
  isCommandBlockedByRedaction,
  isHistoryStepBlockedByRedaction,
  redactDocumentClone,
  scrubDiagnosticsForAgent,
} from "./redactionPolicy";
import { type AgentGroupSummary, dumpAgentYaml, projectGroupsForAgent } from "./agentProjection";

export type { AxAccessMode, AxRedactionRules };

export type WorkspaceTab = "editor" | "search" | "assets" | "history";

interface AgentWorkflowTargetSummary {
  key: string;
  role: string;
  label: string;
  expectedNodeType: string;
  inputName: string;
}

interface AgentStateSnapshot {
  workId: string;
  title: string;
  dirty: boolean;
  tab: WorkspaceTab;
  agentMode: boolean;
  accessMode: AxAccessMode;
  imageAccess: boolean;
  redaction: {
    enabled: boolean;
    alwaysRedactNsfw: boolean;
    nsfwCatalogLoaded: boolean;
    nsfwTagCount: number;
    patternCount: number;
    redactModelTriggers: boolean;
  };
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
    accessMode: AxAccessMode;
    imageAccess: boolean;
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
// Reloads always start in restricted collaboration when AX is active.
export const axAccessMode = ref<AxAccessMode>(agentMode.value ? "restricted" : "off");
export const axPolicy = ref<AxRedactionRules>({ patterns: [], redactModelTriggers: false });
export const axNsfwCatalog = ref<AxNsfwCatalog>(EMPTY_NSFW_CATALOG);
export const axConnectionState = ref<"disconnected" | "connecting" | "connected">("disconnected");

export function setAxAccessMode(mode: AxAccessMode): AxAccessMode {
  if (mode === "off") {
    agentMode.value = false;
    axAccessMode.value = "off";
  } else {
    agentMode.value = true;
    axAccessMode.value = mode;
  }
  if (typeof window !== "undefined") {
    try {
      window.localStorage?.setItem(STORAGE_KEY, agentMode.value ? "1" : "0");
    } catch {
      // Storage may be restricted in sandboxed contexts.
    }
  }
  return axAccessMode.value;
}

export function setAxPolicy(rules: AxRedactionRules): void {
  axPolicy.value = {
    patterns: [...rules.patterns],
    redactModelTriggers: Boolean(rules.redactModelTriggers),
  };
}

export function setAxNsfwCatalog(catalog: AxNsfwCatalog): void {
  axNsfwCatalog.value = catalog;
}

export function setAgentMode(enabled: boolean): boolean {
  const active = Boolean(enabled);
  setAxAccessMode(active ? "restricted" : "off");
  return agentMode.value;
}

const hostStack: AgentBridgeHost[] = [];
let sharedAgentApi: PromptIDEAgentAPI | undefined;

function currentHost(): AgentBridgeHost | null {
  return hostStack.at(-1) ?? null;
}

function effectiveAccessMode(): AxAccessMode {
  return agentMode.value ? (axAccessMode.value === "full-access" ? "full-access" : "restricted") : "off";
}

export function getCurrentAgentApi(): PromptIDEAgentAPI | undefined {
  if (!currentHost()) return undefined;
  return (sharedAgentApi ??= createAgentApi(currentHost));
}

function currentRedactionMatcher(mode: AxAccessMode): CompiledRedactionMatcher {
  return compileRedactionMatcher(axPolicy.value, mode, axNsfwCatalog.value);
}

function buildAgentState(host: AgentBridgeHost): AgentStateSnapshot {
  const store = host.getStore();
  const { session } = store;
  const doc = session.document;
  const mode = effectiveAccessMode();
  const matcher = currentRedactionMatcher(mode);
  const fullAccess = mode === "full-access";
  const visibleDoc = redactDocumentClone(doc, matcher);
  const compiled = compileDocument(visibleDoc);
  const groups = projectGroupsForAgent(doc, visibleDoc, mode, matcher);

  const rawTargets = host.getWorkflowTargets?.() ?? [];
  const workflowTargets = fullAccess
    ? rawTargets
    : rawTargets.map((target) => target.role === "reference" ? { ...target, label: REDACTED_IMAGE_TOKEN } : target);

  return {
    workId: doc.id,
    title: doc.title,
    dirty: session.dirty,
    tab: host.getTab(),
    agentMode: agentMode.value,
    accessMode: mode,
    imageAccess: fullAccess,
    redaction: {
      enabled: !fullAccess,
      alwaysRedactNsfw: true,
      nsfwCatalogLoaded: axNsfwCatalog.value.loaded,
      nsfwTagCount: axNsfwCatalog.value.tagCount,
      patternCount: matcher.patternCount,
      redactModelTriggers: matcher.redactModelTriggers,
    },
    binding: session.binding,
    positive: compiled.positive,
    negative: compiled.negative,
    activeBlockId: host.getActiveBlockId(),
    activeGroupId: host.getActiveGroupId(),
    side: host.getSide(),
    diagnostics: scrubDiagnosticsForAgent(doc, documentDiagnostics(session.frozen), mode, matcher),
    groups,
    selection: session.selection.target,
    workflowTargets,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStoredWorkLike(value: unknown): value is StoredWork {
  return isRecord(value) && isRecord(value.freeze) && isRecord(value.freeze.document);
}

function redactEditResultForAgent(
  result: EditResult,
  matcher: CompiledRedactionMatcher,
): EditResult {
  if (!result.ok) return result;
  return {
    ok: true,
    change: {
      ...result.change,
      document: redactDocumentClone(result.change.document, matcher),
    },
  };
}

function redactStoredWorkForAgent(
  work: StoredWork,
  matcher: CompiledRedactionMatcher,
): StoredWork {
  const document = redactDocumentClone(work.freeze.document, matcher);
  const compiled = compileDocument(document);
  return {
    ...work,
    freeze: {
      ...work.freeze,
      document,
      positive: compiled.positive,
      negative: compiled.negative,
      sourceMap: { positive: [], negative: [] },
    },
  };
}

function redactSaveResultForAgent(
  result: ApiResult<StoredWork>,
  matcher: CompiledRedactionMatcher,
): ApiResult<StoredWork> {
  if (result.ok) {
    return { ok: true, data: redactStoredWorkForAgent(result.data, matcher) };
  }
  const details = result.error.details;
  if (!isRecord(details) || !isStoredWorkLike(details.current)) return result;
  return {
    ok: false,
    error: {
      ...result.error,
      details: {
        ...details,
        current: redactStoredWorkForAgent(details.current, matcher),
      },
    },
  };
}

export function createAgentApi(getHost: () => AgentBridgeHost | null): PromptIDEAgentAPI {
  return {
    describe() {
      const mode = effectiveAccessMode();
      return {
        name: "ComfyUI Prompt IDE",
        version: "2.1.0",
        agentMode: agentMode.value,
        accessMode: mode,
        imageAccess: mode === "full-access",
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
          "redaction",
          "wsRelay",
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
      const store = host.getStore();
      const mode = effectiveAccessMode();
      const matcher = currentRedactionMatcher(mode);
      const blocked = isCommandBlockedByRedaction(store.session.document, command, mode, matcher);
      if (blocked) {
        return { ok: false, reason: { code: "REDACTED_TARGET", message: blocked, targets: [] } };
      }
      return redactEditResultForAgent(store.dispatch(command), matcher);
    },
    undo() {
      const host = getHost();
      if (!host) return { ok: false, reason: { code: "TARGET_MISSING", message: "没有活跃的编辑器会话。", targets: [] } };
      const store = host.getStore();
      const targetFrame = store.session.past.at(-1);
      if (targetFrame) {
        const mode = effectiveAccessMode();
        const blocked = isHistoryStepBlockedByRedaction(
          store.session.document,
          targetFrame.freeze.document,
          mode,
          currentRedactionMatcher(mode),
        );
        if (blocked) {
          return { ok: false, reason: { code: "REDACTED_TARGET", message: blocked, targets: [] } };
        }
      }
      return store.undo();
    },
    redo() {
      const host = getHost();
      if (!host) return { ok: false, reason: { code: "TARGET_MISSING", message: "没有活跃的编辑器会话。", targets: [] } };
      const store = host.getStore();
      const targetFrame = store.session.future.at(-1);
      if (targetFrame) {
        const mode = effectiveAccessMode();
        const blocked = isHistoryStepBlockedByRedaction(
          store.session.document,
          targetFrame.freeze.document,
          mode,
          currentRedactionMatcher(mode),
        );
        if (blocked) {
          return { ok: false, reason: { code: "REDACTED_TARGET", message: blocked, targets: [] } };
        }
      }
      return store.redo();
    },
    async save() {
      const host = getHost();
      if (!host) return { ok: false, error: { code: "NO_ACTIVE_STORE", message: "没有活跃的编辑器会话。", retryable: false } };
      const mode = effectiveAccessMode();
      const matcher = currentRedactionMatcher(mode);
      return redactSaveResultForAgent(await host.save(), matcher);
    },
    exportYaml() {
      const host = getHost();
      if (!host) return null;
      const mode = effectiveAccessMode();
      const matcher = currentRedactionMatcher(mode);
      return dumpAgentYaml(host.getStore().session.document, mode, matcher);
    },
    importYaml(yamlText, mode = "replace") {
      const host = getHost();
      if (!host) return { ok: false, error: "没有活跃的编辑器会话。" };
      try {
        const freeze = loadYamlPrompt(yamlText, "agent-import.yaml");
        const store = host.getStore();
        const access = effectiveAccessMode();
        if (mode === "new") {
          const next = openFrozenDocument(freeze, "workflow", store.session.binding);
          return { ok: true, workId: next.session.document.id };
        }
        const matcher = currentRedactionMatcher(access);
        if (hasAnyRedactedContent(store.session.document, matcher)) {
          return {
            ok: false,
            reason: { code: "REDACTED_TARGET", message: "当前作品包含保密或 NSFW 内容，禁止整段覆写。", targets: [] },
          };
        }
        return redactEditResultForAgent(store.restoreSnapshot(freeze), matcher);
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
  const existing = hostStack.indexOf(host);
  if (existing >= 0) hostStack.splice(existing, 1);
  hostStack.push(host);
  if (typeof window !== "undefined") {
    window.__PROMPT_IDE_AGENT__ ??= (sharedAgentApi ??= createAgentApi(currentHost));
  }
  return () => {
    const index = hostStack.indexOf(host);
    if (index >= 0) hostStack.splice(index, 1);
  };
}
