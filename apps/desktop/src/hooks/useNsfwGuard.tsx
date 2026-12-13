import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { AssetNsfwVerdict } from "@comfy-workbench/protocol";
import { subscribeStudioEvents } from "@/api/studioEvents";
import { checkMediaNsfw } from "@/api/vision";
import {
  assetNsfwKey,
  type NsfwCheckItem,
  shouldSupersedeNsfwVerdict,
} from "@/lib/nsfw";

const BATCH_DEBOUNCE_MS = 16;
const BATCH_SIZE = 12;

type CheckBatchFn = (items: NsfwCheckItem[]) => Promise<{ results: Record<string, AssetNsfwVerdict> }>;

export class NsfwVerdictStore {
  private readonly cache = new Map<string, AssetNsfwVerdict>();
  private readonly pending = new Map<string, NsfwCheckItem>();
  private readonly inflight = new Set<string>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;
  private disposed = false;
  private readonly checkBatch: CheckBatchFn;

  constructor(checkBatch: CheckBatchFn = (items) => checkMediaNsfw(items)) {
    this.checkBatch = checkBatch;
  }

  getVerdict = (key: string): AssetNsfwVerdict | undefined => {
    return key ? this.cache.get(key) : undefined;
  };

  subscribeKey = (key: string, listener: () => void): (() => void) => {
    if (!key) {
      return () => undefined;
    }
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(key);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(key);
      }
    };
  };

  private notifyKey(key: string): void {
    const set = this.listeners.get(key);
    if (!set) {
      return;
    }
    for (const fn of set) {
      fn();
    }
  }

  seedVerdict = (key: string, verdict: AssetNsfwVerdict): void => {
    if (!key) {
      return;
    }
    const existing = this.cache.get(key);
    if (!shouldSupersedeNsfwVerdict(existing, verdict)) {
      return;
    }
    this.cache.set(key, verdict);
    this.notifyKey(key);
  };

  requestCheck = (item: NsfwCheckItem): void => {
    if (!item.id || !item.sha256) {
      return;
    }
    this.disposed = false;
    if (this.cache.has(item.id) || this.inflight.has(item.id) || this.pending.has(item.id)) {
      return;
    }
    this.pending.set(item.id, item);
    this.scheduleFlush();
  };

  private scheduleFlush(): void {
    if (this.disposed || this.flushing || this.timerId !== null || this.pending.size === 0) {
      return;
    }
    this.timerId = setTimeout(() => {
      this.timerId = null;
      void this.flushLoop();
    }, BATCH_DEBOUNCE_MS);
  }

  private async flushLoop(): Promise<void> {
    if (this.flushing || this.disposed) {
      return;
    }
    this.flushing = true;
    try {
      while (!this.disposed && this.pending.size > 0) {
        const batch: NsfwCheckItem[] = [];
        for (const [key, item] of this.pending.entries()) {
          this.pending.delete(key);
          this.inflight.add(key);
          batch.push(item);
          if (batch.length >= BATCH_SIZE) {
            break;
          }
        }
        if (batch.length === 0) {
          break;
        }
        try {
          const res = await this.checkBatch(batch);
          for (const item of batch) {
            this.inflight.delete(item.id);
            const verdict = res.results[item.id] ?? {
              isNsfw: false,
              level: "pending" as const,
              score: 0,
              source: "pending",
              updatedAt: "",
            };
            if (verdict.source !== "error" && verdict.source !== "unavailable") {
              this.seedVerdict(item.id, verdict);
            }
          }
        } catch {
          for (const item of batch) {
            this.inflight.delete(item.id);
          }
        }
      }
    } finally {
      this.flushing = false;
      if (!this.disposed && this.pending.size > 0) {
        this.scheduleFlush();
      }
    }
  }

  activate(): void {
    this.disposed = false;
    if (this.pending.size > 0) {
      this.scheduleFlush();
    }
  }

  pause(): void {
    this.disposed = true;
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
  }
}

interface NsfwGuardContextValue {
  blurEnabled: boolean;
  toggleBlur: () => void;
  store: NsfwVerdictStore;
}

const fallbackStore = new NsfwVerdictStore();

const NsfwGuardContext = createContext<NsfwGuardContextValue>({
  blurEnabled: true,
  toggleBlur: () => undefined,
  store: fallbackStore,
});

export function NsfwGuardProvider({
  children,
  enabled = true,
}: {
  children: React.ReactNode;
  enabled?: boolean;
}) {
  const [blurEnabled, setBlurEnabled] = useState(true);

  const storeRef = useRef<NsfwVerdictStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = new NsfwVerdictStore();
  }
  const store = storeRef.current;

  useEffect(() => {
    if (!enabled) {
      return;
    }
    store.activate();
    const unsubscribe = subscribeStudioEvents({
      onNsfwVerdict: (ev) => {
        const verdict: AssetNsfwVerdict = {
          isNsfw: ev.isNsfw,
          level: ev.level,
          score: ev.score,
          source: ev.source,
          updatedAt: "",
        };
        if (/^[0-9a-f]{64}$/i.test(ev.cacheKey)) {
          const lower = ev.cacheKey.toLowerCase();
          store.seedVerdict(assetNsfwKey(lower), verdict);
          store.seedVerdict(`asset-visual:${lower}`, verdict);
        } else {
          store.seedVerdict(ev.cacheKey, verdict);
        }
      },
    });
    return () => {
      unsubscribe();
      store.pause();
    };
  }, [enabled, store]);

  const toggleBlur = useCallback(() => {
    setBlurEnabled((prev) => !prev);
  }, []);

  const value = useMemo<NsfwGuardContextValue>(
    () => ({ blurEnabled, toggleBlur, store }),
    [blurEnabled, store, toggleBlur],
  );

  return <NsfwGuardContext.Provider value={value}>{children}</NsfwGuardContext.Provider>;
}

export function useNsfwGuard(): NsfwGuardContextValue {
  return useContext(NsfwGuardContext);
}

export function useNsfwVerdict(key: string): AssetNsfwVerdict | undefined {
  const { store } = useContext(NsfwGuardContext);
  const subscribe = useCallback((listener: () => void) => store.subscribeKey(key, listener), [key, store]);
  const getSnapshot = useCallback(() => store.getVerdict(key), [key, store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
