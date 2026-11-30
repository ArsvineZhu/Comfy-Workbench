import type { EditorBinding, FrozenPromptDocument, StoredWork } from "./types";

export type DraftRecord = { freeze: FrozenPromptDocument; saved: StoredWork | null };
type PendingDraft = { draft: DraftRecord; timer: ReturnType<typeof setTimeout> | null; writing?: Promise<void> };

const pending = new Map<string, PendingDraft>();
let database: Promise<IDBDatabase> | null = null;

const bindingKey = (binding: EditorBinding) => [binding.workflowId, binding.nodeLocatorId];
const draftKey = (binding: EditorBinding, workId: string): string => JSON.stringify([...bindingKey(binding), workId]);
const bindingPrefix = (binding: EditorBinding): string => JSON.stringify(bindingKey(binding)).slice(0, -1) + ",";

function connect(): Promise<IDBDatabase> {
  if (database) return database;
  database = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("当前环境无法保存浏览器草稿。"));
      return;
    }
    const request = indexedDB.open("comfyui-prompt-ide", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("drafts");
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error("无法打开草稿存储。"));
    request.onblocked = () => reject(new Error("请关闭另一个正在升级草稿存储的窗口。"));
  }).catch((error) => { database = null; throw error; });
  return database;
}

async function transact<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await connect();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("drafts", mode);
    const request = operation(transaction.objectStore("drafts"));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? new Error("无法保存浏览器草稿。"));
  });
}

function commit(key: string, entry: PendingDraft): Promise<void> {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  if (entry.writing) return entry.writing;
  const write = transact("readwrite", (store) => store.put(entry.draft, key)).then(() => {
    if (pending.get(key) === entry) pending.delete(key);
  }).finally(() => { entry.writing = undefined; });
  entry.writing = write;
  return write;
}

export async function readDraft(binding: EditorBinding, workId: string): Promise<DraftRecord | null> {
  const key = draftKey(binding, workId);
  return pending.get(key)?.draft ?? (await transact("readonly", (store) => store.get(key))) ?? null;
}

export async function listDrafts(binding: EditorBinding): Promise<DraftRecord[]> {
  const prefix = bindingPrefix(binding);
  const range = IDBKeyRange.bound(prefix, prefix + "\uffff");
  const written: DraftRecord[] = await transact("readonly", (store) => store.getAll(range));
  const records = new Map(written.map((entry) => [entry.freeze.document.id, entry]));
  for (const [key, entry] of pending) {
    if (key.startsWith(prefix)) records.set(entry.draft.freeze.document.id, entry.draft);
  }
  return [...records.values()];
}

export async function writeDraft(binding: EditorBinding, draft: DraftRecord): Promise<void> {
  const key = draftKey(binding, draft.freeze.document.id);
  const previous = pending.get(key);
  if (previous?.timer) clearTimeout(previous.timer);
  const entry = { draft, timer: null };
  pending.set(key, entry);
  // Writes start in order even if a database connection is still opening.
  await previous?.writing?.catch(() => {});
  if (pending.get(key) === entry) await commit(key, entry);
}

export function scheduleDraft(
  binding: EditorBinding, draft: DraftRecord, failed: (error: unknown) => void, saved: () => void,
): void {
  const key = draftKey(binding, draft.freeze.document.id);
  const previous = pending.get(key);
  if (previous?.timer) clearTimeout(previous.timer);
  const entry: PendingDraft = { draft, timer: null, writing: previous?.writing };
  entry.timer = setTimeout(() => {
    const previousWrite = entry.writing;
    void Promise.resolve(previousWrite).catch(() => {}).then(() => {
      if (pending.get(key) !== entry) return;
      entry.writing = undefined;
      return commit(key, entry).then(saved);
    }).catch(failed);
  }, 500);
  pending.set(key, entry);
}

export async function flushDraft(binding: EditorBinding): Promise<void> {
  const prefix = bindingPrefix(binding);
  const entries = [...pending.entries()].filter(([key]) => key.startsWith(prefix));
  await Promise.all(entries.map(async ([key, entry]) => {
    await entry.writing?.catch(() => {});
    if (pending.get(key) === entry) {
      entry.writing = undefined;
      await commit(key, entry);
    }
  }));
}
