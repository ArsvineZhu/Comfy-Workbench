<script setup lang="ts">
import "../ui/tokens.css";
import "../ui/primitives.css";
import "./editor.css";
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import {
  agentMode, registerAgentHost, setAgentMode, type WorkspaceTab,
} from "../ax/agentBridge";
import { compareAssetRevision, effectiveContent, extractAsset } from "../document/assets";
import { documentDiagnostics } from "../document/compile";
import { newId, resolveNode, same } from "../document/model";
import { applyPromptOrganization, preparePromptOrganization } from "../document/organize";
import { forkCurrentDocument, openFrozenDocument } from "../document/registry";
import { readDraftError, saveWithRevision } from "../document/store";
import type {
  ApiError, AssetComparison, AssetSnapshot, DocumentDiagnostic, DocumentStore, EditCommand, EditResult,
  FrozenPromptDocument, GroupLocator, InsertTarget, NodeLocator, Polarity, PromptBlock, StoredAsset, StoredWork,
  TextRange,
} from "../document/types";
import { dumpYamlPrompt, loadYamlPrompt } from "../document/yamlPrompt";
import { useIntegrations } from "../integrations/useIntegrations";
import { libraryClient } from "../library/client";
import ActionMenu, { type ActionMenuItem } from "../ui/ActionMenu.vue";
import Icon from "../ui/Icon.vue";
import SegmentedControl, { type SegmentOption } from "../ui/SegmentedControl.vue";
import ToastBanner from "../ui/ToastBanner.vue";
import { applyTheme } from "../ui/theme";
import AssetPicker from "./AssetPicker.vue";
import FinalPromptPreview from "./FinalPromptPreview.vue";
import GroupEditor from "./GroupEditor.vue";
import { activeTokenDrag, endTokenDrag } from "./tokenDrag";
import GroupRail from "./GroupRail.vue";
import HistoryPanel from "./HistoryPanel.vue";
import ReplacePromptDialog from "./ReplacePromptDialog.vue";
import WorkSwitcher from "./WorkSwitcher.vue";
import YamlPromptPreview from "./YamlPromptPreview.vue";
import { contentPreview } from "./assetPreview";
import { isCompositionKey, resolveEditorKey } from "./keyboard";
import { projectTextarea } from "./textareaProjection";

const IntegrationPanel = defineAsyncComponent(() => import("../integrations/components/IntegrationPanel.vue"));

const props = withDefaults(defineProps<{
  store: DocumentStore;
  expanded?: boolean;
  surface?: "app";
  showGenerate?: boolean;
  openEditor?: () => void;
  closeEditor?: () => void;
}>(), { expanded: false, showGenerate: true });

const emit = defineEmits<{ "request-generate": [] }>();

const root = ref<HTMLElement>();
const assetPicker = ref<InstanceType<typeof AssetPicker>>();
const workSwitcher = ref<InstanceType<typeof WorkSwitcher>>();
const session = shallowRef(props.store.session);
const tab = ref<WorkspaceTab>("editor");
const libraryView = ref<"works" | "assets">("works");
const keywordFocus = ref(0);
const toast = ref<{ message: string; kind: "info" | "success" | "error" }>({ message: "", kind: "info" });
const saving = ref(false);
const replacing = ref(false);
const composing = ref(false);
const forkName = ref("");
const editingFork = ref(false);
const workConflict = shallowRef<StoredWork | null>(null);
const checkedGroups = ref<GroupLocator[]>([]);
const assetName = ref("");
const creatingAsset = ref(false);
const comparison = shallowRef<AssetComparison | null>(null);
const replacementAsset = shallowRef<{ instanceId: string; snapshot: AssetSnapshot } | null>(null);
const assetMode = ref<"adopt" | "conflict">("adopt");
const assetBusy = ref(false);
const assetMessage = ref("");
const importFile = ref<File | null>(null);
const importInput = ref<HTMLInputElement>();
const importBusy = ref(false);
const yamlFile = computed(() => /\.ya?ml$/i.test(importFile.value?.name ?? ""));
const yamlPreview = shallowRef<FrozenPromptDocument>();
const collision = ref<"copy" | "skip">("copy");
const draftMessage = ref("");
const checkingSyntax = ref(false);
const organizing = ref(false);
const organizationHint = ref("");
const yamlImportText = ref("");
const showAgentYamlInput = ref(false);

type OrganizationPlan = Extract<Awaited<ReturnType<typeof preparePromptOrganization>>, { ok: true }>["plan"];
const organization = shallowRef<OrganizationPlan>();

let unsubscribe = () => {};

watch(() => props.store, (store) => {
  unsubscribe();
  session.value = store.session;
  workConflict.value = null;
  comparison.value = null;
  replacementAsset.value = null;
  checkedGroups.value = [];
  creatingAsset.value = false;
  editingFork.value = false;
  composing.value = false;
  saving.value = false;
  importFile.value = null;
  yamlPreview.value = undefined;
  if (importInput.value) importInput.value.value = "";
  organization.value = undefined;
  organizationHint.value = "";
  checkingSyntax.value = false;
  showAgentYamlInput.value = false;
  toast.value = { message: "", kind: "info" };
  draftMessage.value = readDraftError(store)?.message ?? "";
  unsubscribe = store.subscribe((state) => {
    session.value = state;
    draftMessage.value = readDraftError(store)?.message ?? "";
  });
}, { immediate: true });

onBeforeUnmount(() => unsubscribe());

const documentState = computed(() => session.value.document);
const blocks = computed(() => documentState.value.blocks);
const activeBlock = computed(() => blocks.value.find((block) => block.id === session.value.selection.target?.instanceId)
  ?? blocks.value.find((block) => effectiveContent(block).groups.length) ?? blocks.value[0]);

const activeGroup = computed(() => {
  const groups = activeBlock.value ? effectiveContent(activeBlock.value).groups : [];
  const target = session.value.selection.target;
  const selected = target && "groupId" in target ? groups.find((group) => group.id === target.groupId) : undefined;
  return selected ?? groups.find((group) => group.categories.some((category) => category.key === "character")) ?? groups[0];
});

const side = computed<Polarity>(() => {
  const target = session.value.selection.target;
  return target && "polarity" in target ? target.polarity : "positive";
});

const activeAsset = computed(() => activeBlock.value?.kind === "asset" ? activeBlock.value : null);

const assetComparison = computed(() => {
  if (!comparison.value) return [];
  return [
    { label: "已固定版本", text: contentPreview(comparison.value.base.asset.content) },
    { label: "本作品当前", text: contentPreview(comparison.value.local) },
    { label: "资产库最新", text: contentPreview(comparison.value.incoming.asset.content) },
  ];
});

const presetPreview = computed(() => {
  if (!activeAsset.value || replacementAsset.value?.instanceId !== activeAsset.value.id) return null;
  return {
    current: contentPreview(effectiveContent(activeAsset.value)),
    incoming: contentPreview(replacementAsset.value.snapshot.asset.content),
  };
});

const diagnostics = computed(() => documentDiagnostics(session.value.frozen));
const syntaxIssues = computed(() => diagnostics.value.filter((diagnostic) => diagnostic.location !== undefined));
const otherDiagnostics = computed(() => diagnostics.value.filter((diagnostic) => diagnostic.location === undefined));

const sectionOptions = computed<SegmentOption[]>(() => [
  {
    id: "editor",
    label: "提示词",
    icon: "sliders",
    dot: syntaxIssues.value.some((d) => d.severity === "warning") ? "warning" : undefined,
  },
  { id: "search", label: "查词与素材", icon: "search" },
  { id: "assets", label: "提示词库", icon: "bookmark" },
  { id: "history", label: "生成对照", icon: "history" },
]);

const blockLabel = (block: PromptBlock): string => block.label || (block.kind === "asset" ? block.pinned.asset.title : "本地分组");
const laneLabel = (polarity: Polarity) => polarity === "positive" ? "正面" : "负面";

function laneTarget(instanceId: string, groupId: string, polarity: Polarity): InsertTarget | null {
  const node = resolveNode(documentState.value, { kind: "lane", instanceId, groupId, polarity });
  if (!node?.lane) return null;
  const run = node.lane.runs.at(-1);
  return {
    instanceId,
    groupId,
    polarity,
    ...(run?.kind === "tokens"
      ? { runId: run.id, afterItemId: run.items.at(-1)?.id ?? null }
      : { runId: null, afterItemId: null }),
  };
}

const insertTarget = computed<InsertTarget | null>(() => {
  if (!activeBlock.value || !activeGroup.value) return null;
  const target = session.value.selection.target;
  if (target?.kind === "item" && resolveNode(documentState.value, target)) {
    const { instanceId, groupId, polarity, runId, itemId } = target;
    return { instanceId, groupId, polarity, runId, afterItemId: itemId };
  }
  return laneTarget(activeBlock.value.id, activeGroup.value.id, side.value);
});

const destinations = computed(() => blocks.value.flatMap((block) => effectiveContent(block).groups.flatMap((group) =>
  (["positive", "negative"] as const).flatMap((polarity) => {
    const target = laneTarget(block.id, group.id, polarity);
    return target ? [{ label: `${blockLabel(block)} · ${group.title} · ${laneLabel(polarity)}`, target }] : [];
  }))));

const overflowMenuItems = computed<ActionMenuItem[]>(() => [
  { id: "organize", label: "按用途整理分组", icon: "sparkles", disabled: organizing.value },
  { id: "syntax", label: syntaxIssues.value.length ? `语法检查 (${syntaxIssues.value.length})` : "检查语法", icon: "alert" },
  { id: "save-asset", label: "保存选中分组为资产", icon: "bookmark", disabled: !activeGroup.value && !checkedGroups.value.length, dividerBefore: true },
  { id: "fork", label: "复制为新作品", icon: "copy" },
  { id: "export-yaml", label: "导出提示词 YAML", icon: "download" },
  { id: "replace", label: "整段自由文本替换", icon: "sliders" },
  { id: "agent-mode", label: "Agent 模式 (AX)", icon: "bot", checked: agentMode.value, dividerBefore: true },
]);

function report(message: string, kind: "info" | "success" = "success") {
  toast.value = { message, kind };
}

function reportError(value: ApiError | string) {
  toast.value = { message: typeof value === "string" ? value : value.message, kind: "error" };
}

function applyResult(result: EditResult): boolean {
  if (!result.ok) { reportError(result.reason.message); return false; }
  if (toast.value.kind === "error") toast.value = { message: "", kind: "info" };
  return true;
}

function command(edit: EditCommand, coalesceKey?: string): boolean {
  if (composing.value && edit.type !== "edit-raw") return false;
  return applyResult(props.store.dispatch(edit, coalesceKey ? { coalesceKey } : undefined));
}

function goTo(address: NodeLocator, scroll = false, highlight?: TextRange) {
  if (!resolveNode(documentState.value, address)) return;
  props.store.setSelection({ target: address });
  if (!scroll) return;
  tab.value = "editor";
  const id = address.kind === "item" ? address.itemId : address.kind === "run" ? address.runId
    : "groupId" in address ? address.groupId : address.instanceId;
  void nextTick(() => {
    const element = root.value?.querySelector<HTMLElement>(`[data-prompt-id="${id}"]`);
    element?.scrollIntoView({ block: "nearest" });
    const field = element?.querySelector<HTMLElement>("button,textarea");
    field?.focus({ preventScroll: true });
    if (highlight && field instanceof HTMLTextAreaElement) field.setSelectionRange(highlight.start, highlight.end);
  });
}

function selectInsertGroup(value: string) {
  const [instanceId, groupId] = value.split("/");
  if (instanceId && groupId) goTo({ kind: "lane", instanceId, groupId, polarity: side.value });
}

function selectInsertPolarity(value: string) {
  if (!activeBlock.value || !activeGroup.value) return;
  if (value === "positive" || value === "negative") {
    goTo({ kind: "lane", instanceId: activeBlock.value.id, groupId: activeGroup.value.id, polarity: value });
  }
}

function undo(redo = false) {
  const result = redo ? props.store.redo() : props.store.undo();
  if (!result.ok) reportError(result.reason.message);
  else if (result.changed) report(redo ? "已重做。" : "已撤销。", "info");
}

function handleOverflowAction(actionId: string) {
  switch (actionId) {
    case "organize": void organizePrompt(); break;
    case "syntax": checkingSyntax.value = !checkingSyntax.value; break;
    case "save-asset": beginAsset(); break;
    case "fork": beginFork(); break;
    case "export-yaml": exportYaml(); break;
    case "replace": replacing.value = true; break;
    case "agent-mode": {
      const next = setAgentMode(!agentMode.value);
      report(next ? "已开启 Agent 模式（低动效 + 结构化 AX 工具）。" : "已关闭 Agent 模式。", "info");
      break;
    }
  }
}

async function organizePrompt(preset: "portrait" | "empty" =
  session.value.frozen.positive || session.value.frozen.negative ? "portrait" : "empty") {
  if (organizing.value || composing.value) return;
  const store = props.store;
  organizationHint.value = "";
  organizing.value = true;
  try {
    const result = await preparePromptOrganization(store, preset);
    if (store !== props.store) return;
    if (result.ok) organization.value = result.plan;
    else if (preset === "portrait") organizationHint.value = result.message;
    else reportError(result.message);
  } catch (reason) {
    if (store === props.store) reportError(reason instanceof Error ? reason.message : String(reason));
  } finally {
    organizing.value = false;
  }
}

function applyOrganization() {
  if (!organization.value || composing.value) return;
  if (applyResult(applyPromptOrganization(props.store, organization.value))) {
    organization.value = undefined;
    report("已按用途分组，发送的提示词保持原样。");
  }
}

function syntaxPosition(diagnostic: DocumentDiagnostic) {
  const location = diagnostic.location;
  if (!location) return "";
  const preceding = session.value.frozen[location.polarity].slice(0, location.outputRange.start);
  const lines = projectTextarea(preceding).value.split("\n");
  return `${laneLabel(location.polarity)} · 第 ${lines.length} 行第 ${(lines.at(-1)?.length ?? 0) + 1} 列`;
}

function locateSyntax(diagnostic: DocumentDiagnostic) {
  const { location, targets: [source] } = diagnostic;
  if (!location || !source) return;
  const { start, end } = location.outputRange;
  const freeze = session.value.frozen;
  const segment = freeze.sourceMap[location.polarity].find((part) => part.part === "raw" && part.start <= start && start < part.end);
  if (!segment || segment.owner.kind !== "run") {
    goTo(source, true);
    return;
  }
  const prompt = freeze[location.polarity];
  goTo(segment.owner, true, {
    start: projectTextarea(prompt.slice(segment.start, start)).value.length,
    end: projectTextarea(prompt.slice(segment.start, Math.min(end, segment.end))).value.length,
  });
}

function toggleGroup(group: GroupLocator) {
  const target = { instanceId: group.instanceId, groupId: group.groupId };
  if (checkedGroups.value.some((entry) => same(entry, target))) {
    checkedGroups.value = checkedGroups.value.filter((entry) => !same(entry, target));
  } else {
    checkedGroups.value = [...checkedGroups.value, target];
  }
}

async function save(revision?: string) {
  if (composing.value || saving.value) return { ok: false as const, error: { code: "BUSY", message: "正在保存。", retryable: true } };
  const store = props.store;
  saving.value = true;
  const result = revision === undefined ? await store.save() : await saveWithRevision(store, revision);
  if (props.store !== store) return result;
  saving.value = false;
  if (!result.ok) {
    workConflict.value = (result.error.details?.current as StoredWork | undefined) ?? null;
    reportError(result.error);
    return result;
  }
  workConflict.value = null;
  report(store.session.dirty ? "已保存提交时的内容，当前尚有新编辑未保存。" : "作品已保存。");
  return result;
}

function beginFork() {
  forkName.value = `${documentState.value.title} · 副本`;
  editingFork.value = true;
}

function fork() {
  if (composing.value || !forkName.value.trim()) return;
  forkCurrentDocument(props.store, forkName.value);
  editingFork.value = false;
  report("已创建新作品。");
}

function insertAsset(snapshot: StoredAsset) {
  const result = command({
    type: "insert-block",
    afterInstanceId: activeBlock.value?.id ?? blocks.value.at(-1)?.id ?? null,
    payload: { kind: "asset", snapshot: { asset: snapshot.asset, revision: snapshot.revision } },
  });
  if (result) { tab.value = "editor"; report("已添加分组预设。"); }
}

function choosePreset(snapshot: StoredAsset) {
  if (!activeAsset.value) return;
  replacementAsset.value = { instanceId: activeAsset.value.id, snapshot: { asset: snapshot.asset, revision: snapshot.revision } };
  tab.value = "editor";
}

function adopt(snapshot: AssetSnapshot | null = null) {
  if (activeAsset.value?.id === replacementAsset.value?.instanceId) snapshot ??= replacementAsset.value?.snapshot ?? null;
  if (!activeAsset.value || !snapshot) return;
  if (command({ type: "replace-preset", instanceId: activeAsset.value.id, snapshot })) {
    comparison.value = null;
    replacementAsset.value = null;
    report("已替换此实例的正负内容。");
  }
}

function beginAsset() {
  assetName.value = activeGroup.value?.title ?? "新资产";
  creatingAsset.value = true;
}

async function saveAsset() {
  if (!assetName.value.trim() || assetBusy.value || composing.value) return;
  const store = props.store;
  const selection = checkedGroups.value.length ? checkedGroups.value : activeGroup.value && activeBlock.value
    ? [{ instanceId: activeBlock.value.id, groupId: activeGroup.value.id }] : [];
  try {
    const asset = extractAsset(documentState.value, selection, { assetId: newId(), title: assetName.value });
    assetBusy.value = true;
    const result = await libraryClient.saveAsset({ asset }, null);
    if (store !== props.store) return;
    if (!result.ok) { reportError(result.error); return; }
    creatingAsset.value = false;
    checkedGroups.value = [];
    report(`资产已保存 · ${result.data.asset.title}`);
    void assetPicker.value?.refresh();
  } catch (reason) {
    reportError(reason instanceof Error ? reason.message : String(reason));
  } finally {
    assetBusy.value = false;
  }
}

async function checkAsset(mode: "adopt" | "conflict") {
  const block = activeAsset.value;
  if (!block) return;
  const store = props.store;
  assetMessage.value = "";
  const result = await libraryClient.getAsset(block.pinned.asset.id);
  if (store !== props.store || activeAsset.value?.id !== block.id) return;
  if (!result.ok) { assetMessage.value = result.error.message; return; }
  if (mode === "adopt" && result.data.revision === block.pinned.revision && !block.working) {
    assetMessage.value = "当前实例已使用最新资产。";
    report("当前实例已使用最新资产。", "info");
    return;
  }
  assetMode.value = mode;
  comparison.value = compareAssetRevision(store.session.document, block.id, { asset: result.data.asset, revision: result.data.revision });
}

async function updateAsset(revision?: string) {
  const block = activeAsset.value;
  if (!block || assetBusy.value || composing.value) return;
  const store = props.store;
  assetBusy.value = true;
  try {
    const asset = { ...block.pinned.asset, content: effectiveContent(block) };
    const result = await libraryClient.saveAsset({ asset }, revision ?? block.pinned.revision);
    if (store !== props.store || activeAsset.value?.id !== block.id) return;
    if (!result.ok) {
      reportError(result.error);
      if (result.error.code === "REVISION_MISMATCH") await checkAsset("conflict");
      return;
    }
    const snapshot = { asset: result.data.asset, revision: result.data.revision };
    comparison.value = null;
    void assetPicker.value?.refresh();
    const current = activeAsset.value;
    if (current && same(current, block) && command({ type: "replace-preset", instanceId: current.id, snapshot })) {
      report("资产已更新。");
    } else {
      replacementAsset.value = { instanceId: block.id, snapshot };
      assetMessage.value = "资产库已保存。可以在此查看并采用新版本。";
    }
  } finally {
    assetBusy.value = false;
  }
}

async function exportBundle(assetIds: string[], workIds: string[]) {
  const result = await libraryClient.exportBundle(assetIds, workIds);
  if (!result.ok) { reportError(result.error); return; }
  const url = URL.createObjectURL(new Blob([JSON.stringify(result.data, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "prompt-ide-library.prompt-ide.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importBundle() {
  const file = importFile.value;
  if (!file || importBusy.value) return;
  const isYaml = yamlFile.value;
  const store = props.store;
  const current = () => store === props.store && importFile.value === file;
  importBusy.value = true;
  try {
    const text = await file.text();
    if (!current()) return;
    if (isYaml) {
      if (current()) yamlPreview.value = loadYamlPrompt(text, file.name);
      return;
    }
    const result = await libraryClient.importBundle({ bundle: JSON.parse(text), collisions: collision.value });
    if (!result.ok) { reportError(result.error); return; }
    report(`已导入 ${result.data.imported.length} 项，跳过 ${result.data.skipped.length} 项。`);
    void assetPicker.value?.refresh();
    void workSwitcher.value?.refresh();
  } catch (reason) {
    if (current()) reportError(isYaml && reason instanceof Error ? reason.message : "无法读取所选的库文件。");
  } finally {
    importBusy.value = false;
  }
}

function openYamlPrompt() {
  if (!yamlPreview.value) return;
  try {
    openFrozenDocument(yamlPreview.value, "workflow", props.store.session.binding);
    yamlPreview.value = undefined;
    tab.value = "editor";
    report("已从 YAML 打开新提示词。");
    void nextTick(() => root.value?.querySelector<HTMLElement>(".pie-title")?.focus());
  } catch (reason) {
    reportError(reason instanceof Error ? reason.message : "无法打开 YAML 提示词。");
  }
}

function restore(snapshot: FrozenPromptDocument, mode: "current" | "new") {
  if (mode === "new") {
    openFrozenDocument(snapshot, "generation", props.store.session.binding);
    report("已从历史创建新作品。");
    tab.value = "editor";
  } else if (applyResult(props.store.restoreSnapshot(snapshot))) {
    report("已恢复历史内容。");
    tab.value = "editor";
  }
}

function replacePrompt(value: { positive: string; negative: string }) {
  if (command({ type: "replace-entire-prompt", ...value })) replacing.value = false;
}

function composition(event: CompositionEvent, active: boolean) {
  composing.value = active;
  if (event.target instanceof HTMLElement) {
    if (active) event.target.setAttribute("data-prompt-ide-composing", "");
    else event.target.removeAttribute("data-prompt-ide-composing");
  }
}

function queue() {
  if (!composing.value) emit("request-generate");
}

function showSelectedPrompt() {
  tab.value = "editor";
  const target = insertTarget.value;
  if (target) goTo({ kind: "lane", instanceId: target.instanceId, groupId: target.groupId, polarity: target.polarity }, true);
}

function exportYaml() {
  const blob = new Blob([dumpYamlPrompt(documentState.value)], { type: "application/yaml;charset=utf-8" });
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = "prompt.prompt.yaml";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

async function copyAgentYaml() {
  try {
    await navigator.clipboard.writeText(dumpYamlPrompt(documentState.value));
    report("已复制结构化 YAML。");
  } catch {
    reportError("无法访问剪贴板。可在更多编辑操作中导出提示词 YAML。");
  }
}

async function copyAgentJson() {
  const bridge = (window as Window & { __PROMPT_IDE_AGENT__?: { getState(): unknown } }).__PROMPT_IDE_AGENT__;
  const json = JSON.stringify(bridge?.getState() ?? {}, null, 2);
  await navigator.clipboard.writeText(json).catch(() => {});
  report("已复制 JSON 状态。");
}

function applyAgentYaml() {
  if (!yamlImportText.value.trim()) return;
  try {
    const freeze = loadYamlPrompt(yamlImportText.value, "agent-paste.yaml");
    if (applyResult(props.store.restoreSnapshot(freeze))) {
      showAgentYamlInput.value = false;
      yamlImportText.value = "";
      report("已应用结构化 YAML（可一次撤销）。");
    }
  } catch (reason) {
    reportError(reason instanceof Error ? reason.message : "YAML 格式无效。");
  }
}

function keys(event: KeyboardEvent) {
  if (composing.value || isCompositionKey(event)) {
    event.stopPropagation();
    return;
  }
  const action = resolveEditorKey(event);
  if (!action) return;
  event.preventDefault();
  event.stopPropagation();
  switch (action) {
    case "save": void save(); break;
    case "undo": undo(); break;
    case "redo": undo(true); break;
    case "queue": queue(); break;
    case "focus-search":
      tab.value = "search";
      keywordFocus.value++;
  }
}

let unregisterAgent: (() => void) | undefined;
onMounted(() => {
  applyTheme(root.value);
  unregisterAgent = registerAgentHost({
    getStore: () => props.store,
    getTab: () => tab.value,
    setTab: (next) => { tab.value = next; },
    getSide: () => side.value,
    getActiveBlockId: () => activeBlock.value?.id ?? null,
    getActiveGroupId: () => activeGroup.value?.id ?? null,
    selectGroup: (groupId, polarity) => {
      for (const block of blocks.value) {
        const group = effectiveContent(block).groups.find((g) => g.id === groupId);
        if (group) {
          goTo({ kind: "lane", instanceId: block.id, groupId: group.id, polarity: polarity ?? side.value });
          return true;
        }
      }
      return false;
    },
    save: () => save(),
    getWorkflowTargets: () => useIntegrations(props.store).targets().map(({ key, role, label, target }) => ({
      key,
      role,
      label,
      expectedNodeType: target.expectedNodeType,
      inputName: target.inputName,
    })),
  });
});

onBeforeUnmount(() => unregisterAgent?.());

function onPanelDragOver(event: DragEvent) {
  if (!activeTokenDrag.value) return;
  event.preventDefault();
  event.stopPropagation();
}

function onPanelDrop(event: DragEvent) {
  if (!activeTokenDrag.value) return;
  event.preventDefault();
  event.stopPropagation();
  endTokenDrag();
}
</script>

<template>
  <div
    ref="root"
    class="pie-panel"
    :class="{ 'pie-expanded': expanded, 'pie-app': surface === 'app' }"
    :data-agent-mode="agentMode ? 'true' : undefined"
    :data-prompt-ide-composing="composing ? '' : undefined"
    data-ax-region="prompt-ide-shell"
    @keydown.capture="keys"
    @compositionstart.capture="composition($event, true)"
    @compositionend.capture="composition($event, false)"
    @dragover="onPanelDragOver"
    @drop="onPanelDrop"
  >
    <header class="pie-header">
      <div class="pie-identity">
        <input
          class="pie-title"
          aria-label="作品名称"
          :value="documentState.title"
          @change="command({ type: 'set-metadata', target: { kind: 'document' }, title: ($event.target as HTMLInputElement).value })"
        >
        <span class="pie-badge pie-status-pill" :class="saving ? 'pie-badge-accent' : session.dirty ? 'pie-badge-warning' : 'pie-badge-positive'" aria-live="polite">
          <span class="pie-dot" />
          {{ saving ? "正在保存…" : session.dirty ? "未保存" : "已保存" }}
        </span>
      </div>

      <div class="pie-header-actions">
        <div class="pie-history-btns">
          <button
            type="button"
            class="pie-quiet pie-icon-btn"
            aria-label="撤销"
            title="撤销 (Ctrl/Cmd+Z)"
            :disabled="!session.past.length"
            @click="undo()"
          >
            <Icon name="undo" :size="15" />
          </button>
          <button
            type="button"
            class="pie-quiet pie-icon-btn"
            aria-label="重做"
            title="重做 (Ctrl/Cmd+Shift+Z)"
            :disabled="!session.future.length"
            @click="undo(true)"
          >
            <Icon name="redo" :size="15" />
          </button>
        </div>

        <ActionMenu
          label="更多编辑操作"
          :show-label="false"
          :items="overflowMenuItems"
          align="end"
          @select="handleOverflowAction"
        />

        <button
          type="button"
          :class="session.dirty ? 'pie-tonal' : 'pie-quiet'"
          :disabled="saving"
          data-ax-action="save-work"
          @click="save()"
        >
          <Icon name="save" :size="14" />
          <span>保存</span>
        </button>

        <button
          v-if="showGenerate !== false"
          type="button"
          class="pie-primary"
          :disabled="composing"
          data-ax-action="generate"
          @click="queue"
        >
          <Icon name="play" :size="12" />
          <span>生成</span>
        </button>

        <button
          v-if="!expanded && surface !== 'app' && openEditor"
          type="button"
          class="pie-quiet pie-icon-btn"
          aria-label="扩大编辑"
          title="扩大编辑"
          @click="openEditor()"
        >
          <Icon name="expand" :size="15" />
        </button>

        <button
          v-if="closeEditor"
          type="button"
          class="pie-quiet pie-icon-btn"
          aria-label="关闭编辑器"
          title="关闭"
          :disabled="composing"
          @click="closeEditor()"
        >
          <Icon name="close" :size="15" />
        </button>
      </div>
    </header>

    <div class="pie-nav-row">
      <SegmentedControl v-model="tab" label="创作工作区" :options="sectionOptions" fill />
    </div>

    <div v-if="agentMode" class="pie-card pie-agent-bar" role="region" aria-label="Agent 协作控制条" data-ax-region="agent-bar">
      <div class="pie-agent-info">
        <span class="pie-badge pie-badge-accent"><Icon name="bot" :size="12" /> AX Agent 模式</span>
        <code class="pie-mono pie-agent-id">work:{{ documentState.id.slice(0, 8) }}</code>
        <span class="pie-agent-hint">window.__PROMPT_IDE_AGENT__ 已就绪</span>
      </div>
      <div class="pie-agent-actions">
        <button type="button" class="pie-quiet pie-compact-btn" @click="copyAgentYaml">
          <Icon name="copy" :size="13" /> 复制 YAML
        </button>
        <button type="button" class="pie-quiet pie-compact-btn" @click="copyAgentJson">
          <Icon name="copy" :size="13" /> 复制 JSON 状态
        </button>
        <button type="button" class="pie-tonal pie-compact-btn" :aria-expanded="showAgentYamlInput" @click="showAgentYamlInput = !showAgentYamlInput">
          应用 YAML
        </button>
        <button type="button" class="pie-quiet pie-compact-btn" @click="setAgentMode(false)">退出 AX</button>
      </div>
      <form v-if="showAgentYamlInput" class="pie-agent-yaml-form" @submit.prevent="applyAgentYaml">
        <textarea
          v-model="yamlImportText"
          class="pie-mono"
          rows="5"
          placeholder="粘贴结构化 YAML（title / groups）直接更新当前作品…"
          aria-label="YAML 内容"
        />
        <div class="pie-actions">
          <button type="button" class="pie-quiet" @click="showAgentYamlInput = false">取消</button>
          <button type="submit" class="pie-primary" :disabled="!yamlImportText.trim()">应用到当前作品</button>
        </div>
      </form>
    </div>

    <ToastBanner
      :message="toast.message"
      :kind="toast.kind"
      @dismiss="toast.message = ''"
    />

    <p v-if="draftMessage" class="pie-card pie-draft-error" role="status">
      <Icon name="alert" :size="15" />
      <span>浏览器草稿保存失败：{{ draftMessage }}。请使用顶部“保存”写入作品库。</span>
    </p>

    <!-- Conflict / Fork / Asset Extraction Callouts -->
    <section v-if="workConflict" class="pie-card pie-callout" aria-label="作品冲突">
      <header class="pie-callout-header">
        <strong><Icon name="alert" :size="15" /> 作品已在其他窗口更新</strong>
      </header>
      <div class="pie-pair">
        <div class="pie-compare-pane"><strong>库中正面</strong><pre class="pie-mono">{{ workConflict.freeze.positive }}</pre></div>
        <div class="pie-compare-pane"><strong>库中负面</strong><pre class="pie-mono">{{ workConflict.freeze.negative }}</pre></div>
        <div class="pie-compare-pane"><strong>本作品正面</strong><pre class="pie-mono">{{ session.frozen.positive }}</pre></div>
        <div class="pie-compare-pane"><strong>本作品负面</strong><pre class="pie-mono">{{ session.frozen.negative }}</pre></div>
      </div>
      <div class="pie-actions">
        <button type="button" class="pie-primary" @click="save(workConflict.revision)">以当前内容覆盖保存</button>
        <button type="button" class="pie-tonal" @click="beginFork">另存为新作品</button>
        <button type="button" class="pie-quiet" @click="workConflict = null">保留当前编辑</button>
      </div>
    </section>

    <form v-if="editingFork" class="pie-card pie-inline-form" @submit.prevent="fork">
      <label class="pie-field pie-inline-grow">
        <span>新作品名称</span>
        <input v-model="forkName" autofocus>
      </label>
      <div class="pie-actions">
        <button type="button" class="pie-quiet" @click="editingFork = false">取消</button>
        <button type="submit" class="pie-primary" :disabled="!forkName.trim()">创建新作品</button>
      </div>
    </form>

    <form v-if="creatingAsset" class="pie-card pie-inline-form" @submit.prevent="saveAsset">
      <label class="pie-field pie-inline-grow">
        <span>新资产名称（将包含 {{ checkedGroups.length || 1 }} 个分组）</span>
        <input v-model="assetName" autofocus>
      </label>
      <div class="pie-actions">
        <button type="button" class="pie-quiet" @click="creatingAsset = false">取消</button>
        <button type="submit" class="pie-primary" :disabled="assetBusy || !assetName.trim()">保存新资产</button>
      </div>
    </form>

    <!-- Main Workspace Columns -->
    <div class="pie-workspace" :data-tab="tab">
      <!-- Tab 1: Prompt Editor -->
      <section v-show="tab === 'editor'" class="pie-editor-stage" aria-label="当前作品编辑器" data-ax-region="editor">
        <GroupRail
          :blocks="blocks"
          :active-block="activeBlock"
          :active-group="activeGroup"
          :side="side"
          :checked-groups="checkedGroups"
          :composing="composing"
          :asset-busy="assetBusy"
          :asset-message="assetMessage"
          @select="address => goTo(address)"
          @command="cmd => command(cmd)"
          @toggle-asset="toggleGroup"
          @check-asset="mode => checkAsset(mode)"
          @update-asset="updateAsset()"
          @browse-assets="tab = 'assets'; libraryView = 'assets'"
        />

        <section v-if="organizationHint" class="pie-card pie-callout" aria-label="用途整理选项">
          <p>{{ organizationHint }}</p>
          <div class="pie-actions">
            <button type="button" class="pie-tonal" @click="organizePrompt('empty')">添加人像空白分组</button>
            <button type="button" class="pie-quiet" @click="organizationHint = ''">关闭</button>
          </div>
        </section>

        <section v-if="organization" class="pie-card pie-callout" aria-label="用途分组预览">
          <header class="pie-callout-header">
            <strong><Icon name="sparkles" :size="15" /> 用途分组预览</strong>
            <span class="pie-muted-note">正负提示词的最终输出文字与顺序保持不变</span>
          </header>
          <ol class="pie-group-plan">
            <li v-for="(title, index) in organization.groupTitles" :key="index">{{ title }}</li>
          </ol>
          <div class="pie-actions">
            <button type="button" class="pie-quiet" @click="organization = undefined">取消</button>
            <button type="button" class="pie-primary" @click="applyOrganization">应用分组</button>
          </div>
        </section>

        <section v-if="checkingSyntax" class="pie-card pie-callout pie-syntax-panel" aria-label="语法检查">
          <header class="pie-callout-header">
            <strong>
              <Icon :name="syntaxIssues.length ? 'alert' : 'check'" :size="15" />
              {{ syntaxIssues.length ? `发现 ${syntaxIssues.length} 处语法提醒` : "语法检查通过" }}
            </strong>
            <button type="button" class="pie-quiet pie-icon-btn" aria-label="关闭语法检查" @click="checkingSyntax = false">
              <Icon name="close" :size="14" />
            </button>
          </header>
          <p v-if="!syntaxIssues.length" class="pie-muted-note" role="status">未发现括号未配对或字面括号转义问题。</p>
          <ul v-else class="pie-diagnostics">
            <li v-for="(diagnostic, index) in syntaxIssues" :key="index">
              <div class="pie-diagnostic-copy">
                <span class="pie-badge pie-badge-warning pie-num">{{ syntaxPosition(diagnostic) }}</span>
                <small>{{ diagnostic.message }}</small>
              </div>
              <button v-if="diagnostic.targets[0]" type="button" class="pie-tonal pie-compact-btn" @click="locateSyntax(diagnostic)">
                <Icon name="locate" :size="13" /> 定位
              </button>
            </li>
          </ul>
        </section>

        <template v-for="block in blocks" :key="block.id">
          <div v-show="activeBlock?.id === block.id" class="pie-block" :data-prompt-id="block.id">
            <GroupEditor
              v-for="(group, groupIndex) in effectiveContent(block).groups"
              v-show="activeGroup?.id === group.id"
              :key="group.id"
              :group="group"
              :instance-id="block.id"
              :inherited-lock="block.locked"
              :active="activeBlock?.id === block.id && activeGroup?.id === group.id"
              :asset="block.kind === 'asset'"
              :working="block.kind === 'asset' && block.working !== null"
              :selected="checkedGroups.some(entry => same(entry, { instanceId: block.id, groupId: group.id }))"
              :order="groupIndex"
              :group-ids="effectiveContent(block).groups.map(({ id }) => id)"
              :destinations="destinations"
              @command="command"
              @select="goTo"
            />
          </div>
        </template>

        <FinalPromptPreview
          :freeze="session.frozen"
          :initial-side="side"
          :issue-count="syntaxIssues.length"
          @locate="address => goTo(address, true)"
          @message="msg => report(msg)"
          @toggle-syntax="checkingSyntax = !checkingSyntax"
        />

        <details v-if="otherDiagnostics.length" class="pie-card pie-other-diagnostics">
          <summary>重复或冲突建议 ({{ otherDiagnostics.length }})</summary>
          <ul class="pie-diagnostics">
            <li v-for="(diagnostic, index) in otherDiagnostics" :key="index">
              <span>{{ diagnostic.message }}</span>
              <div class="pie-actions">
                <button v-for="(target, source) in diagnostic.targets" :key="source" type="button" class="pie-quiet pie-compact-btn" @click="goTo(target, true)">
                  定位
                </button>
              </div>
            </li>
          </ul>
        </details>

        <section v-if="comparison && comparison.instanceId === activeAsset?.id" class="pie-card pie-callout" aria-label="资产版本比较">
          <header class="pie-callout-header"><strong>资产版本比较</strong></header>
          <div class="pie-compare-grid">
            <article v-for="version in assetComparison" :key="version.label" class="pie-compare-pane">
              <h4>{{ version.label }}</h4>
              <strong class="pie-compare-side">正面</strong><pre class="pie-mono">{{ version.text.positive }}</pre>
              <strong class="pie-compare-side">负面</strong><pre class="pie-mono">{{ version.text.negative }}</pre>
            </article>
          </div>
          <div class="pie-actions">
            <button v-if="assetMode === 'conflict'" type="button" class="pie-primary" :disabled="assetBusy" @click="updateAsset(comparison.incoming.revision)">
              以当前内容更新资产
            </button>
            <button v-else type="button" class="pie-primary" @click="adopt(comparison.incoming)">采用资产最新内容</button>
            <button type="button" class="pie-tonal" @click="beginAsset">另存资产</button>
            <button type="button" class="pie-quiet" @click="comparison = null">保持本作品</button>
          </div>
        </section>

        <section v-if="presetPreview && activeAsset" class="pie-card pie-callout" aria-label="预设替换">
          <header class="pie-callout-header"><strong>替换 {{ blockLabel(activeAsset) }}</strong></header>
          <div class="pie-pair">
            <div class="pie-compare-pane"><strong>当前正面</strong><pre class="pie-mono">{{ presetPreview.current.positive }}</pre></div>
            <div class="pie-compare-pane"><strong>新预设正面</strong><pre class="pie-mono">{{ presetPreview.incoming.positive }}</pre></div>
            <div class="pie-compare-pane"><strong>当前负面</strong><pre class="pie-mono">{{ presetPreview.current.negative }}</pre></div>
            <div class="pie-compare-pane"><strong>新预设负面</strong><pre class="pie-mono">{{ presetPreview.incoming.negative }}</pre></div>
          </div>
          <div class="pie-actions">
            <button type="button" class="pie-quiet" @click="replacementAsset = null">取消</button>
            <button type="button" class="pie-primary" @click="adopt()">替换正负两侧</button>
          </div>
        </section>
      </section>

      <!-- Tab 2: Tag Discovery, Images & Models -->
      <aside v-show="tab === 'search'" class="pie-column pie-search" aria-label="查词与素材" data-ax-region="search-and-assets">
        <IntegrationPanel
          :key="session.document.id"
          :store="store"
          :insert-target="insertTarget"
          :focus-request="keywordFocus"
          @result="reportError"
          @show-prompt="showSelectedPrompt"
        >
          <template #target>
            <ActionMenu
              v-if="activeGroup && activeBlock"
              :label="`插入到 ${activeGroup.title} · ${laneLabel(side)}`"
              icon="locate"
              tonal
              compact
              align="start"
            >
              <div class="pie-target-popover">
                <label v-if="destinations.length > 2" class="pie-field">
                  <span>目标分组</span>
                  <select :value="`${activeBlock.id}/${activeGroup.id}`" @change="selectInsertGroup(($event.target as HTMLSelectElement).value)">
                    <optgroup v-for="block in blocks" :key="block.id" :label="blockLabel(block)">
                      <option v-for="group in effectiveContent(block).groups" :key="group.id" :value="`${block.id}/${group.id}`">{{ group.title }}</option>
                    </optgroup>
                  </select>
                </label>
                <label class="pie-field">
                  <span>插入方向</span>
                  <select :value="side" @change="selectInsertPolarity(($event.target as HTMLSelectElement).value)">
                    <option value="positive">正面提示词</option>
                    <option value="negative">负面提示词</option>
                  </select>
                </label>
              </div>
            </ActionMenu>
          </template>
        </IntegrationPanel>
      </aside>

      <!-- Tab 3: Library (Works & Assets + YAML Import) -->
      <section v-show="tab === 'assets'" class="pie-column pie-library-stage" aria-label="提示词库" data-ax-region="library">
        <div class="pie-library-bar">
          <SegmentedControl
            v-model="libraryView"
            size="sm"
            role-mode="group"
            label="提示词库视图"
            :options="[
              { id: 'works', label: '整套提示词', icon: 'folder' },
              { id: 'assets', label: '分组预设', icon: 'bookmark' },
            ]"
          />
          <ActionMenu label="导入 YAML / 库" icon="upload" compact align="end">
            <form class="pie-import-popover" @submit.prevent="importBundle">
              <label class="pie-field">
                <span>选择 `.yaml` / `.yml` 或 `.json` 库文件</span>
                <input
                  ref="importInput"
                  type="file"
                  accept=".yaml,.yml,.json"
                  @change="importFile = ($event.target as HTMLInputElement).files?.[0] ?? null; yamlPreview = undefined"
                >
              </label>
              <label v-if="importFile && !yamlFile" class="pie-field">
                <span>已有同 ID 记录</span>
                <select v-model="collision">
                  <option value="copy">创建副本</option>
                  <option value="skip">跳过</option>
                </select>
              </label>
              <button type="submit" class="pie-primary" :disabled="!importFile || importBusy || Boolean(yamlPreview)">
                {{ importBusy ? "读取中…" : yamlFile ? "预览 YAML" : "开始导入" }}
              </button>
            </form>
          </ActionMenu>
        </div>

        <YamlPromptPreview v-if="yamlPreview" :freeze="yamlPreview" @open="openYamlPrompt" @cancel="yamlPreview = undefined" />

        <AssetPicker
          v-show="libraryView === 'assets'"
          ref="assetPicker"
          :browse="tab === 'assets' && libraryView === 'assets'"
          :replace-label="activeAsset ? blockLabel(activeAsset) : undefined"
          @insert="insertAsset"
          @replace="choosePreset"
          @export="id => exportBundle([id], [])"
        />
      </section>

      <!-- Single WorkSwitcher instance: shows recovery banners on any tab, full list in library works view -->
      <WorkSwitcher
        v-show="tab !== 'assets' || libraryView === 'works'"
        ref="workSwitcher"
        :store="store"
        :browse="tab === 'assets' && libraryView === 'works'"
        @message="msg => report(msg)"
        @opened="tab = 'editor'"
        @export="id => exportBundle([], [id])"
      />

      <!-- Tab 4: History -->
      <section v-show="tab === 'history'" class="pie-column" aria-label="生成对照">
        <HistoryPanel :session="session" :active="tab === 'history'" @restore="restore" @locate="address => goTo(address, true)" />
      </section>
    </div>

    <ReplacePromptDialog
      v-if="replacing"
      :source="{ positive: session.frozen.positive, negative: session.frozen.negative }"
      @replace="replacePrompt"
      @close="replacing = false"
    />
  </div>
</template>
