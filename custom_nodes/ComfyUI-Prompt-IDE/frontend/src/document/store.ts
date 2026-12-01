import { applyCommand } from "./commands";
import { freezeDocument } from "./compile";
import { scheduleDraft } from "./drafts";
import { descendants, lockPath, newId, same } from "./model";
import { getLibraryPersistence } from "./persistence";
import { validateFreeze } from "./validate";
import type {
  ApiError, ApiResult, DocumentSession, DocumentStore, EditCommand, EditRejection, EditResult, EditorBinding,
  EditorSelection, FrozenPromptDocument, HistoryFrame, HistoryResult, HostInputChange, HostInputs,
  PromptDocument, StoredWork,
} from "./types";

const capacity = 100;
const coalesceTime = 750;
type Save = (revision?: string) => Promise<ApiResult<StoredWork>>;
const saves = new WeakMap<DocumentStore, Save>();
const draftErrors = new WeakMap<DocumentStore, ApiError>();
const failure = (code: ApiError["code"], message: string, retryable = true): ApiError => ({ code, message, retryable });

export function readDraftError(store: DocumentStore): ApiError | null {
  return draftErrors.get(store) ?? null;
}

export function saveWithRevision(store: DocumentStore, revision: string): Promise<ApiResult<StoredWork>> {
  const save = saves.get(store);
  return save ? save(revision) : store.save();
}

function frozen(document: PromptDocument): FrozenPromptDocument {
  return freezeDocument(document, { freezeId: newId(), createdAt: new Date().toISOString() });
}

export function createDocumentStore(
  initial: FrozenPromptDocument, saved: StoredWork | null, binding: EditorBinding, hostInputs?: HostInputs,
): DocumentStore {
  validateFreeze(initial);
  let session: DocumentSession = {
    binding: { ...binding }, document: initial.document, frozen: initial, saved,
    selection: { target: null }, past: [], future: [],
    dirty: !saved || !same(initial.document, saved.freeze.document),
  };
  let coalescing: { key: string; time: number } | null = null;
  const listeners = new Set<(state: DocumentSession) => void>();
  let saving: Promise<ApiResult<StoredWork>> | null = null;

  function notify() {
    for (const listener of listeners) listener(session);
  }

  function keepDraft() {
    scheduleDraft(binding, { freeze: session.frozen, saved: session.saved }, (error) => {
      draftErrors.set(store, failure("DRAFT_FAILED", error instanceof Error ? error.message : "无法保存浏览器草稿。"));
      notify();
    }, () => {
      if (draftErrors.delete(store)) notify();
    });
  }

  function synchronize(overrides: Partial<DocumentSession>, persist = true) {
    session = { ...session, ...overrides };
    session.dirty = !session.saved || !same(session.document, session.saved.freeze.document);
    if (persist) keepDraft();
    notify();
  }

  function currentFrame(changes?: HostInputChange[]): HistoryFrame {
    return { freeze: session.frozen, selection: session.selection, ...(changes?.length ? { hostChanges: changes } : {}) };
  }

  function commit(document: PromptDocument, next: FrozenPromptDocument, selection: EditorSelection, changes: HostInputChange[] = [], key?: string) {
    const time = performance.now();
    const merged = key && key === coalescing?.key && time - coalescing.time <= coalesceTime && session.past.length > 0;
    coalescing = key ? { key, time } : null;
    synchronize({
      document, frozen: next, selection,
      past: merged ? session.past : [...session.past.slice(-(capacity - 1)), currentFrame(changes)],
      future: [],
    });
  }

  function applyHost(changes: HostInputChange[], forward: boolean): EditRejection | null {
    if (!changes.length) return null;
    const targets = changes.map(({ target }) => target);
    const issue = (code: EditRejection["code"], message: string, hostTargets = targets): EditRejection =>
      ({ code, message, targets: [], hostTargets });
    if (!hostInputs) return issue("HOST_INPUT_UNAVAILABLE", "当前会话没有连接宿主输入。");
    for (const [index, target] of targets.entries()) {
      if (targets.slice(0, index).some((candidate) => same(target, candidate))) {
        return issue("HOST_INPUT_UNAVAILABLE", "同一个宿主输入只能在一笔操作中设置一次。", [target]);
      }
      if (target.workflowId !== binding.workflowId) return issue("HOST_INPUT_UNAVAILABLE", "工作流已切换，请重新选择应用目标。", [target]);
    }
    const reads = forward ? "before" : "after";
    const writes = forward ? "after" : "before";
    for (const change of changes) {
      const { target } = change;
      try {
        if (!Object.is(hostInputs.readHostInput(target), change[reads])) {
          return issue("HOST_INPUT_CHANGED", `${target.inputName} 已更改，请重新选择目标值。`, [target]);
        }
        hostInputs.validateHostInput(target, change[writes]);
      } catch (error) {
        return issue("HOST_INPUT_UNAVAILABLE", error instanceof Error ? error.message : "当前宿主输入无法编辑。", [target]);
      }
    }
    const applied: HostInputChange[] = [];
    try {
      for (const change of changes) {
        if (Object.is(change.before, change.after)) continue;
        applied.push(change);
        hostInputs.applyHostInput(change.target, change[writes]);
      }
    } catch (error) {
      const failed: typeof targets = [];
      for (const change of applied.reverse()) {
        try {
          if (!Object.is(hostInputs.readHostInput(change.target), change[reads])) {
            hostInputs.applyHostInput(change.target, change[reads]);
          }
        } catch { failed.push(change.target); }
      }
      return issue("HOST_WRITE_FAILED", failed.length
        ? "写入失败，部分宿主输入无法恢复。请检查所列控件。"
        : error instanceof Error ? error.message : "无法写入宿主输入。", failed.length ? failed : targets);
    }
    return null;
  }

  function applyEdit(command: EditCommand | null, changes: HostInputChange[], key?: string): EditResult {
    const result: EditResult = command ? applyCommand(session.document, command, { newId })
      : { ok: true, change: { document: session.document, affected: [], changed: false } };
    if (!result.ok) { coalescing = null; return result; }
    const { change } = result;
    const hostChanges = structuredClone(changes);
    const active = hostChanges.filter((item) => !Object.is(item.before, item.after));
    const next = change.changed ? frozen(change.document) : session.frozen;
    const rejected = applyHost(hostChanges, true);
    if (rejected) { coalescing = null; return { ok: false, reason: rejected }; }
    if (change.changed || active.length) {
      const selection = change.focus ? { target: change.focus } : session.selection;
      commit(next.document, next, selection, active, hostChanges.length ? undefined : key);
    } else if (!key) coalescing = null;
    return { ok: true, change: { ...change, document: session.document, changed: change.changed || Boolean(active.length) } };
  }

  function recall(direction: "undo" | "redo"): HistoryResult {
    coalescing = null;
    const source = direction === "undo" ? session.past : session.future;
    const frame = source.at(-1);
    if (!frame) return { ok: true, changed: false };
    const rejected = applyHost(frame.hostChanges ?? [], direction === "redo");
    if (rejected) return { ok: false, reason: rejected };
    const current = currentFrame(frame.hostChanges);
    synchronize({
      frozen: frame.freeze, document: frame.freeze.document, selection: frame.selection,
      past: direction === "undo" ? source.slice(0, -1) : [...session.past.slice(-(capacity - 1)), current],
      future: direction === "redo" ? source.slice(0, -1) : [...session.future, current],
    });
    return { ok: true, changed: true };
  }

  async function saveRevision(revision?: string): Promise<ApiResult<StoredWork>> {
    const persistence = getLibraryPersistence();
    const submitted = session.frozen;
    const precondition = revision ?? session.saved?.revision ?? null;
    let result = await persistence.saveWork({ freeze: submitted }, precondition);
    if (!result.ok && result.error.code === "REVISION_MISMATCH") {
      const latest = await persistence.getWork(submitted.document.id);
      if (latest.ok) {
        if (same(latest.data.freeze.document, submitted.document)) result = latest;
        else return { ok: false, error: {
          ...result.error, message: "作品已在另一个会话更新。请选择保留的内容。",
          details: { ...result.error.details, current: latest.data },
        } };
      }
    }
    if (result.ok) synchronize({ saved: { ...result.data, freeze: submitted } });
    return result;
  }

  const store: DocumentStore = {
    get session() { return session; },
    dispatch(command, options) {
      return applyEdit(command, [], command.type === "edit-raw" ? options?.coalesceKey : undefined);
    },
    dispatchCombined(command, changes) { return applyEdit(command, changes); },
    setSelection(selection) {
      if (same(selection, session.selection)) return;
      coalescing = null;
      synchronize({ selection: structuredClone(selection) }, false);
    },
    restoreSnapshot(snapshot) {
      coalescing = null;
      try { validateFreeze(snapshot); }
      catch (error) { return { ok: false, reason: { code: "INVALID_DOCUMENT", message: String(error), targets: [] } }; }
      const document = { ...snapshot.document, id: session.document.id, title: session.document.title };
      const changed = !same(document, session.document);
      const locks = session.document.blocks.filter((block) => {
        const incoming = document.blocks.find((entry) => entry.id === block.id);
        return !same(block, incoming) || document.blocks.indexOf(incoming!) !== session.document.blocks.indexOf(block)
          || !same(document.blockSeparator, session.document.blockSeparator);
      }).flatMap((block) => descendants(session.document, { kind: "block", instanceId: block.id }))
        .flatMap((target) => lockPath(session.document, target));
      if (locks.length) return { ok: false, reason: { code: "LOCKED_TARGET", message: "请先解锁将被历史快照替换的内容。", targets: locks } };
      if (changed) {
        const next = frozen(document);
        commit(next.document, next, { target: null });
      }
      return { ok: true, change: { document: session.document, changed, affected: [] } };
    },
    undo() { return recall("undo"); },
    redo() { return recall("redo"); },
    save() { return save(); },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  function save(revision?: string): Promise<ApiResult<StoredWork>> {
    if (saving) return saving;
    coalescing = null;
    const task = saveRevision(revision).catch((error): ApiResult<StoredWork> => ({
      ok: false, error: failure("SAVE_FAILED", error instanceof Error ? error.message : "无法保存作品。"),
    })).finally(() => { saving = null; });
    saving = task;
    return task;
  }

  saves.set(store, save);
  return store;
}
