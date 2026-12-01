import { computed, ref, shallowRef, type Ref } from "vue";
import { compareAssetRevision, extractAsset } from "../document/assets";
import { effectiveContent, newId, same } from "../document/model";
import { applyPromptOrganization, preparePromptOrganization } from "../document/organize";
import { forkCurrentDocument } from "../document/registry";
import { saveWithRevision } from "../document/store";
import type {
  ApiError, ApiResult, AssetBlock, AssetComparison, AssetSnapshot, DocumentStore, EditCommand,
  FrozenPromptDocument, GroupLocator, PromptBlock, PromptGroup, StoredAsset, StoredWork,
} from "../document/types";
import { libraryClient } from "../library/client";

export type OrganizationPlan = Extract<Awaited<ReturnType<typeof preparePromptOrganization>>, { ok: true }>["plan"];

export interface AssetWorkflowDeps {
  getStore: () => DocumentStore;
  getFrozen: () => FrozenPromptDocument;
  getBlocks: () => PromptBlock[];
  getActiveBlock: () => PromptBlock | undefined;
  getActiveGroup: () => PromptGroup | undefined;
  composing: Ref<boolean>;
  command: (edit: EditCommand, coalesceKey?: string) => boolean;
  report: (message: string, kind?: "info" | "success") => void;
  reportError: (value: ApiError | string) => void;
  onRefreshAssets: () => void;
  onOpenEditor: () => void;
}

export function useAssetWorkflow(deps: AssetWorkflowDeps) {
  const saving = ref(false);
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
  const organizing = ref(false);
  const organizationHint = ref("");
  const organization = shallowRef<OrganizationPlan>();

  const activeAsset = computed<AssetBlock | null>(() => {
    const block = deps.getActiveBlock();
    return block?.kind === "asset" ? block : null;
  });

  const replacementSnapshot = computed(() =>
    activeAsset.value && replacementAsset.value?.instanceId === activeAsset.value.id
      ? replacementAsset.value.snapshot
      : null,
  );

  function resetForStore() {
    workConflict.value = null;
    comparison.value = null;
    replacementAsset.value = null;
    checkedGroups.value = [];
    creatingAsset.value = false;
    editingFork.value = false;
    saving.value = false;
    organization.value = undefined;
    organizationHint.value = "";
  }

  function applyResult(ok: boolean, message?: string) {
    if (!ok && message) deps.reportError(message);
    return ok;
  }

  async function save(revision?: string): Promise<ApiResult<StoredWork>> {
    if (deps.composing.value || saving.value) {
      return { ok: false, error: { code: "BUSY", message: "正在保存。", retryable: true } };
    }
    const store = deps.getStore();
    saving.value = true;
    const result = revision === undefined ? await store.save() : await saveWithRevision(store, revision);
    if (deps.getStore() !== store) return result;
    saving.value = false;
    if (!result.ok) {
      workConflict.value = (result.error.details?.current as StoredWork | undefined) ?? null;
      deps.reportError(result.error);
      return result;
    }
    workConflict.value = null;
    deps.report(store.session.dirty ? "已保存提交时的内容，当前尚有新编辑未保存。" : "作品已保存。");
    return result;
  }

  function toggleGroup(group: GroupLocator) {
    const target = { instanceId: group.instanceId, groupId: group.groupId };
    checkedGroups.value = checkedGroups.value.some((entry) => same(entry, target))
      ? checkedGroups.value.filter((entry) => !same(entry, target))
      : [...checkedGroups.value, target];
  }

  function beginFork() {
    forkName.value = `${deps.getStore().session.document.title} · 副本`;
    editingFork.value = true;
  }

  function fork() {
    if (deps.composing.value || !forkName.value.trim()) return;
    forkCurrentDocument(deps.getStore(), forkName.value);
    editingFork.value = false;
    deps.report("已创建新作品。");
  }

  function insertAsset(snapshot: StoredAsset) {
    const blocks = deps.getBlocks();
    const ok = deps.command({
      type: "insert-block",
      afterInstanceId: deps.getActiveBlock()?.id ?? blocks.at(-1)?.id ?? null,
      payload: { kind: "asset", snapshot: { asset: snapshot.asset, revision: snapshot.revision } },
    });
    if (ok) {
      deps.onOpenEditor();
      deps.report("已添加分组预设。");
    }
  }

  function choosePreset(snapshot: StoredAsset) {
    if (!activeAsset.value) return;
    replacementAsset.value = {
      instanceId: activeAsset.value.id,
      snapshot: { asset: snapshot.asset, revision: snapshot.revision },
    };
    deps.onOpenEditor();
  }

  function adopt(snapshot: AssetSnapshot | null = null) {
    if (activeAsset.value?.id === replacementAsset.value?.instanceId) snapshot ??= replacementAsset.value?.snapshot ?? null;
    if (!activeAsset.value || !snapshot) return;
    if (deps.command({ type: "replace-preset", instanceId: activeAsset.value.id, snapshot })) {
      comparison.value = null;
      replacementAsset.value = null;
      deps.report("已替换此实例的正负内容。");
    }
  }

  function beginAsset() {
    assetName.value = deps.getActiveGroup()?.title ?? "新资产";
    creatingAsset.value = true;
  }

  async function saveAsset() {
    if (!assetName.value.trim() || assetBusy.value || deps.composing.value) return;
    const store = deps.getStore();
    const group = deps.getActiveGroup();
    const block = deps.getActiveBlock();
    const selection = checkedGroups.value.length
      ? checkedGroups.value
      : group && block
        ? [{ instanceId: block.id, groupId: group.id }]
        : [];
    try {
      const asset = extractAsset(store.session.document, selection, { assetId: newId(), title: assetName.value });
      assetBusy.value = true;
      const result = await libraryClient.saveAsset({ asset }, null);
      if (store !== deps.getStore()) return;
      if (!result.ok) { deps.reportError(result.error); return; }
      creatingAsset.value = false;
      checkedGroups.value = [];
      deps.report(`资产已保存 · ${result.data.asset.title}`);
      deps.onRefreshAssets();
    } catch (reason) {
      deps.reportError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      assetBusy.value = false;
    }
  }

  async function checkAsset(mode: "adopt" | "conflict") {
    const block = activeAsset.value;
    if (!block) return;
    const store = deps.getStore();
    assetMessage.value = "";
    const result = await libraryClient.getAsset(block.pinned.asset.id);
    if (store !== deps.getStore() || activeAsset.value?.id !== block.id) return;
    if (!result.ok) { assetMessage.value = result.error.message; return; }
    if (mode === "adopt" && result.data.revision === block.pinned.revision && !block.working) {
      assetMessage.value = "当前实例已使用最新资产。";
      deps.report("当前实例已使用最新资产。", "info");
      return;
    }
    assetMode.value = mode;
    comparison.value = compareAssetRevision(
      store.session.document,
      block.id,
      { asset: result.data.asset, revision: result.data.revision },
    );
  }

  async function updateAsset(revision?: string) {
    const block = activeAsset.value;
    if (!block || assetBusy.value || deps.composing.value) return;
    const store = deps.getStore();
    assetBusy.value = true;
    try {
      const asset = { ...block.pinned.asset, content: effectiveContent(block) };
      const result = await libraryClient.saveAsset({ asset }, revision ?? block.pinned.revision);
      if (store !== deps.getStore() || activeAsset.value?.id !== block.id) return;
      if (!result.ok) {
        deps.reportError(result.error);
        if (result.error.code === "REVISION_MISMATCH") await checkAsset("conflict");
        return;
      }
      const snapshot = { asset: result.data.asset, revision: result.data.revision };
      comparison.value = null;
      deps.onRefreshAssets();
      const current = activeAsset.value;
      if (current && same(current, block) && deps.command({ type: "replace-preset", instanceId: current.id, snapshot })) {
        deps.report("资产已更新。");
      } else {
        replacementAsset.value = { instanceId: block.id, snapshot };
        assetMessage.value = "资产库已保存。可以在此查看并采用新版本。";
      }
    } finally {
      assetBusy.value = false;
    }
  }

  async function organizePrompt(preset: "portrait" | "empty" =
    deps.getFrozen().positive || deps.getFrozen().negative ? "portrait" : "empty") {
    if (organizing.value || deps.composing.value) return;
    const store = deps.getStore();
    organizationHint.value = "";
    organizing.value = true;
    try {
      const result = await preparePromptOrganization(store, preset);
      if (store !== deps.getStore()) return;
      if (result.ok) organization.value = result.plan;
      else if (preset === "portrait") organizationHint.value = result.message;
      else deps.reportError(result.message);
    } catch (reason) {
      if (store === deps.getStore()) deps.reportError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      organizing.value = false;
    }
  }

  function applyOrganization() {
    if (!organization.value || deps.composing.value) return;
    const result = applyPromptOrganization(deps.getStore(), organization.value);
    if (applyResult(result.ok, result.ok ? undefined : result.reason.message)) {
      organization.value = undefined;
      deps.report("已按用途分组，发送的提示词保持原样。");
    }
  }

  async function addMissingPresetGroups() {
    if (organizing.value || deps.composing.value) return;
    const store = deps.getStore();
    organizing.value = true;
    try {
      const result = await preparePromptOrganization(store, "empty");
      if (store !== deps.getStore()) return;
      if (!result.ok) { deps.report(result.message, "info"); return; }
      const applied = applyPromptOrganization(store, result.plan);
      if (applyResult(applied.ok, applied.ok ? undefined : applied.reason.message)) {
        deps.report(`已添加 ${result.plan.groupTitles.length} 个常用分组。`);
      }
    } catch (reason) {
      if (store === deps.getStore()) deps.reportError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      organizing.value = false;
    }
  }

  return {
    saving, forkName, editingFork, workConflict, checkedGroups, assetName, creatingAsset,
    comparison, replacementAsset, assetMode, assetBusy, assetMessage,
    organizing, organizationHint, organization, activeAsset, replacementSnapshot,
    resetForStore, save, toggleGroup, beginFork, fork, insertAsset, choosePreset, adopt,
    beginAsset, saveAsset, checkAsset, updateAsset, organizePrompt, applyOrganization, addMissingPresetGroups,
  };
}
