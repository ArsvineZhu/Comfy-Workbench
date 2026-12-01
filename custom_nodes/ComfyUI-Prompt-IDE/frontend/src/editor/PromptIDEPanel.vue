<script setup lang="ts">
import "../ui/tokens.css";
import "../ui/primitives.css";
import "./editor.css";
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { agentMode, setAgentMode, type WorkspaceTab } from "../ax/agentBridge";
import { scheduleAxStatePush } from "../ax/axRelay";
import { documentDiagnostics } from "../document/compile";
import { blockDisplayLabel, effectiveContent, resolveNode } from "../document/model";
import { openFrozenDocument } from "../document/registry";
import { readDraftError } from "../document/store";
import type {
  ApiError, DocumentStore, EditCommand, EditResult, FrozenPromptDocument,
  InsertTarget, NodeLocator, Polarity, TextRange,
} from "../document/types";
import SegmentedControl, { type SegmentOption } from "../ui/SegmentedControl.vue";
import ToastBanner from "../ui/ToastBanner.vue";
import ActiveGroupBar from "./ActiveGroupBar.vue";
import AssetPicker from "./AssetPicker.vue";
import AssetRevisionCallouts from "./AssetRevisionCallouts.vue";
import AxAgentBar from "./AxAgentBar.vue";
import FinalPromptPreview from "./FinalPromptPreview.vue";
import GroupEditor from "./GroupEditor.vue";
import GroupRail from "./GroupRail.vue";
import HistoryPanel from "./HistoryPanel.vue";
import InsertTargetMenu from "./InsertTargetMenu.vue";
import LibraryImportMenu from "./LibraryImportMenu.vue";
import OrganizationCallouts from "./OrganizationCallouts.vue";
import PanelHeader from "./PanelHeader.vue";
import PromptDiagnosticsPanel from "./PromptDiagnosticsPanel.vue";
import ReplacePromptDialog from "./ReplacePromptDialog.vue";
import WorkSwitcher from "./WorkSwitcher.vue";
import YamlPromptPreview from "./YamlPromptPreview.vue";
import { activeGroupDrag, endGroupDrag } from "./groupDrag";
import { isCompositionKey, resolveEditorKey } from "./keyboard";
import { laneLabel, resolveLaneInsertTarget } from "./laneHelpers";
import { activeTokenDrag, endTokenDrag } from "./tokenDrag";
import { useAssetWorkflow } from "./useAssetWorkflow";
import { downloadLibraryBundle, downloadYamlPrompt, usePanelAgentHost } from "./usePanelAgentHost";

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
const replacing = ref(false);
const composing = ref(false);
const yamlPreview = shallowRef<FrozenPromptDocument>();
const draftMessage = ref("");
const checkingSyntax = ref(false);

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

const totalGroups = computed(() =>
  blocks.value.reduce((sum, block) => sum + effectiveContent(block).groups.length, 0),
);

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

const insertTarget = computed<InsertTarget | null>(() => {
  if (!activeBlock.value || !activeGroup.value) return null;
  const target = session.value.selection.target;
  if (target?.kind === "item" && resolveNode(documentState.value, target)) {
    const { instanceId, groupId, polarity, runId, itemId } = target;
    return { instanceId, groupId, polarity, runId, afterItemId: itemId };
  }
  return resolveLaneInsertTarget(documentState.value, activeBlock.value.id, activeGroup.value.id, side.value);
});

const destinations = computed(() => blocks.value.flatMap((block) => effectiveContent(block).groups.flatMap((group) =>
  (["positive", "negative"] as const).flatMap((polarity) => {
    const target = resolveLaneInsertTarget(documentState.value, block.id, group.id, polarity);
    return target ? [{ label: `${blockDisplayLabel(block)} · ${group.title} · ${laneLabel(polarity)}`, target }] : [];
  }))));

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

const wf = useAssetWorkflow({
  getStore: () => props.store,
  getFrozen: () => session.value.frozen,
  getBlocks: () => blocks.value,
  getActiveBlock: () => activeBlock.value,
  getActiveGroup: () => activeGroup.value,
  composing,
  command,
  report,
  reportError,
  onRefreshAssets: () => void assetPicker.value?.refresh(),
  onOpenEditor: () => { tab.value = "editor"; },
});

const {
  saving, forkName, editingFork, workConflict, checkedGroups, assetName, creatingAsset,
  comparison, assetMode, assetBusy, assetMessage, organizing, organizationHint, organization,
  activeAsset, replacementSnapshot, replacementAsset,
} = wf;

let unsubscribe = () => {};

watch(() => props.store, (store) => {
  unsubscribe();
  session.value = store.session;
  wf.resetForStore();
  composing.value = false;
  yamlPreview.value = undefined;
  checkingSyntax.value = false;
  toast.value = { message: "", kind: "info" };
  draftMessage.value = readDraftError(store)?.message ?? "";
  unsubscribe = store.subscribe((state) => {
    session.value = state;
    draftMessage.value = readDraftError(store)?.message ?? "";
    if (agentMode.value) scheduleAxStatePush();
  });
}, { immediate: true });

watch(tab, () => {
  if (agentMode.value) scheduleAxStatePush();
});

onBeforeUnmount(() => unsubscribe());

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

function undo(redo = false) {
  const result = redo ? props.store.redo() : props.store.undo();
  if (!result.ok) reportError(result.reason.message);
  else if (result.changed) report(redo ? "已重做。" : "已撤销。", "info");
}

function handleOverflowAction(actionId: string) {
  switch (actionId) {
    case "organize": void wf.organizePrompt(); break;
    case "syntax": checkingSyntax.value = !checkingSyntax.value; break;
    case "save-asset": wf.beginAsset(); break;
    case "fork": wf.beginFork(); break;
    case "export-yaml": downloadYamlPrompt(documentState.value); break;
    case "replace": replacing.value = true; break;
    case "agent-mode": {
      const next = setAgentMode(!agentMode.value);
      report(next ? "已开启 Agent 模式（低动效 + 结构化 AX 工具）。" : "已关闭 Agent 模式。", "info");
      break;
    }
  }
}

function onBundleImported(message: string) {
  report(message);
  void assetPicker.value?.refresh();
  void workSwitcher.value?.refresh();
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
    case "save": void wf.save(); break;
    case "undo": undo(); break;
    case "redo": undo(true); break;
    case "queue": queue(); break;
    case "focus-search":
      tab.value = "search";
      keywordFocus.value++;
  }
}

usePanelAgentHost({
  root,
  getStore: () => props.store,
  getTab: () => tab.value,
  setTab: (next) => { tab.value = next; },
  getSide: () => side.value,
  getBlocks: () => blocks.value,
  getActiveBlockId: () => activeBlock.value?.id ?? null,
  getActiveGroupId: () => activeGroup.value?.id ?? null,
  goTo: (address) => goTo(address),
  save: () => wf.save(),
  report,
});

function onPanelDragOver(event: DragEvent) {
  if (!activeTokenDrag.value && !activeGroupDrag.value) return;
  event.preventDefault();
  event.stopPropagation();
}

function onPanelDrop(event: DragEvent) {
  if (!activeTokenDrag.value && !activeGroupDrag.value) return;
  event.preventDefault();
  event.stopPropagation();
  endTokenDrag();
  endGroupDrag();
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
    <PanelHeader
      :title="documentState.title"
      :dirty="session.dirty"
      :saving="saving"
      :composing="composing"
      :can-undo="session.past.length > 0"
      :can-redo="session.future.length > 0"
      :organizing="organizing"
      :syntax-issue-count="syntaxIssues.length"
      :can-save-asset="Boolean(activeGroup || checkedGroups.length)"
      :show-generate="showGenerate !== false"
      :expanded="expanded"
      :surface="surface"
      :open-editor="openEditor"
      :close-editor="closeEditor"
      @rename-work="title => command({ type: 'set-metadata', target: { kind: 'document' }, title })"
      @undo="undo()"
      @redo="undo(true)"
      @action="handleOverflowAction"
      @save="wf.save()"
      @generate="queue"
    />

    <div class="pie-nav-row">
      <SegmentedControl v-model="tab" label="创作工作区" :options="sectionOptions" fill />
    </div>

    <AxAgentBar
      v-if="agentMode"
      :document="documentState"
      :restore-yaml="freeze => applyResult(store.restoreSnapshot(freeze))"
      @report="(msg, kind) => report(msg, kind)"
      @error="msg => reportError(msg)"
    />

    <ToastBanner :message="toast.message" :kind="toast.kind" @dismiss="toast.message = ''" />

    <p v-if="draftMessage" class="pie-card pie-draft-error" role="status">
      <Icon name="alert" :size="15" />
      <span>浏览器草稿保存失败：{{ draftMessage }}。请使用顶部“保存”写入作品库。</span>
    </p>

    <AssetRevisionCallouts
      :work-conflict="workConflict"
      :session-frozen="session.frozen"
      @save-conflict="revision => wf.save(revision)"
      @begin-fork="wf.beginFork"
      @dismiss-conflict="workConflict = null"
    />

    <form v-if="editingFork" class="pie-card pie-inline-form" @submit.prevent="wf.fork">
      <label class="pie-field pie-inline-grow">
        <span>新作品名称</span>
        <input v-model="forkName" autofocus>
      </label>
      <div class="pie-actions">
        <button type="button" class="pie-quiet" @click="editingFork = false">取消</button>
        <button type="submit" class="pie-primary" :disabled="!forkName.trim()">创建新作品</button>
      </div>
    </form>

    <form v-if="creatingAsset" class="pie-card pie-inline-form" @submit.prevent="wf.saveAsset">
      <label class="pie-field pie-inline-grow">
        <span>新资产名称（将包含 {{ checkedGroups.length || 1 }} 个分组）</span>
        <input v-model="assetName" autofocus>
      </label>
      <div class="pie-actions">
        <button type="button" class="pie-quiet" @click="creatingAsset = false">取消</button>
        <button type="submit" class="pie-primary" :disabled="assetBusy || !assetName.trim()">保存新资产</button>
      </div>
    </form>

    <div class="pie-workspace" :data-tab="tab">
      <section v-show="tab === 'editor'" class="pie-editor-stage" aria-label="当前作品编辑器" data-ax-region="editor">
        <GroupRail
          :blocks="blocks"
          :active-block="activeBlock"
          :active-group="activeGroup"
          :side="side"
          :composing="composing"
          @select="address => goTo(address)"
          @command="cmd => command(cmd)"
          @add-all-presets="wf.addMissingPresetGroups"
        />

        <ActiveGroupBar
          v-if="activeBlock && activeGroup"
          :blocks="blocks"
          :active-block="activeBlock"
          :active-group="activeGroup"
          :total-groups="totalGroups"
          :checked-groups="checkedGroups"
          :composing="composing"
          :asset-busy="assetBusy"
          :asset-message="assetMessage"
          @command="cmd => command(cmd)"
          @toggle-asset="wf.toggleGroup"
          @check-asset="mode => wf.checkAsset(mode)"
          @update-asset="wf.updateAsset()"
          @browse-assets="tab = 'assets'; libraryView = 'assets'"
        />

        <OrganizationCallouts
          :organization-hint="organizationHint"
          :organization="organization"
          @organize-empty="wf.organizePrompt('empty')"
          @dismiss-hint="organizationHint = ''"
          @cancel="organization = undefined"
          @apply="wf.applyOrganization"
        />

        <PromptDiagnosticsPanel
          :checking-syntax="checkingSyntax"
          :syntax-issues="syntaxIssues"
          :other-diagnostics="[]"
          :frozen="session.frozen"
          @close-syntax="checkingSyntax = false"
          @locate="(target, highlight) => goTo(target, true, highlight)"
        />

        <div v-if="activeBlock" class="pie-block" :data-prompt-id="activeBlock.id">
          <GroupEditor
            v-if="activeGroup"
            :key="`${activeBlock.id}:${activeGroup.id}`"
            :group="activeGroup"
            :instance-id="activeBlock.id"
            :inherited-lock="activeBlock.locked"
            :inherited-redacted="Boolean(activeBlock.redacted)"
            :asset="activeBlock.kind === 'asset'"
            :working="activeBlock.kind === 'asset' && activeBlock.working !== null"
            :destinations="destinations"
            @command="command"
            @select="goTo"
          />
        </div>

        <FinalPromptPreview
          :freeze="session.frozen"
          :initial-side="side"
          :issue-count="syntaxIssues.length"
          @locate="address => goTo(address, true)"
          @message="msg => report(msg)"
          @toggle-syntax="checkingSyntax = !checkingSyntax"
        />

        <PromptDiagnosticsPanel
          :checking-syntax="false"
          :syntax-issues="[]"
          :other-diagnostics="otherDiagnostics"
          :frozen="session.frozen"
          @locate="(target, highlight) => goTo(target, true, highlight)"
        />

        <AssetRevisionCallouts
          :comparison="comparison"
          :asset-mode="assetMode"
          :asset-busy="assetBusy"
          :active-asset="activeAsset"
          :replacement-snapshot="replacementSnapshot"
          @update-asset="revision => wf.updateAsset(revision)"
          @adopt="snapshot => wf.adopt(snapshot)"
          @begin-asset="wf.beginAsset"
          @dismiss-comparison="comparison = null"
          @dismiss-replacement="replacementAsset = null"
        />
      </section>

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
            <InsertTargetMenu
              v-if="activeGroup && activeBlock"
              :blocks="blocks"
              :active-block="activeBlock"
              :active-group="activeGroup"
              :side="side"
              :has-multiple-destinations="destinations.length > 2"
              @select="address => goTo(address)"
            />
          </template>
        </IntegrationPanel>
      </aside>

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
          <LibraryImportMenu
            :store="store"
            :has-yaml-preview="Boolean(yamlPreview)"
            @preview-yaml="freeze => { yamlPreview = freeze; }"
            @imported="onBundleImported"
            @error="msg => reportError(msg)"
          />
        </div>

        <YamlPromptPreview v-if="yamlPreview" :freeze="yamlPreview" @open="openYamlPrompt" @cancel="yamlPreview = undefined" />

        <AssetPicker
          v-show="libraryView === 'assets'"
          ref="assetPicker"
          :browse="tab === 'assets' && libraryView === 'assets'"
          :replace-label="activeAsset ? blockDisplayLabel(activeAsset) : undefined"
          @insert="wf.insertAsset"
          @replace="wf.choosePreset"
          @export="id => downloadLibraryBundle([id], [], reportError)"
        />
      </section>

      <WorkSwitcher
        v-show="tab !== 'assets' || libraryView === 'works'"
        ref="workSwitcher"
        :store="store"
        :browse="tab === 'assets' && libraryView === 'works'"
        @message="msg => report(msg)"
        @opened="tab = 'editor'"
        @export="id => downloadLibraryBundle([], [id], reportError)"
      />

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
