import { useSyncExternalStore } from "react";

const MAX_JOB_LOG_LINES = 5_000;

export interface JobLogState {
  jobId: string | null;
  lines: readonly string[];
  totalLines: number;
  lastLine: string | undefined;
}

const EMPTY_LINES: readonly string[] = [];

function createEmptyState(jobId: string | null = null): JobLogState {
  return { jobId, lines: EMPTY_LINES, totalLines: 0, lastLine: undefined };
}

function clampLines(lines: readonly string[]): readonly string[] {
  return lines.length > MAX_JOB_LOG_LINES
    ? lines.slice(lines.length - MAX_JOB_LOG_LINES)
    : lines;
}

export class JobLogStore {
  private state: JobLogState = createEmptyState();
  private offset = 0;
  private pending: string[] = [];
  private rafId: number | null = null;
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): JobLogState => this.state;

  getOffset(jobId: string): number {
    return this.state.jobId === jobId ? this.offset : 0;
  }

  reset(jobId: string | null, initialLines: readonly string[] = EMPTY_LINES, nextOffset?: number): void {
    this.cancelScheduledFlush();
    this.pending = [];
    const trimmed = initialLines.length > 0 ? clampLines(initialLines) : EMPTY_LINES;
    this.offset = nextOffset ?? initialLines.length;
    this.state = {
      jobId,
      lines: trimmed,
      totalLines: initialLines.length,
      lastLine: trimmed.at(-1),
    };
    this.emit();
  }

  mergeHydrated(jobId: string, lines: readonly string[], requestedOffset: number, nextOffset: number): void {
    this.cancelScheduledFlush();
    const pending = this.pending;
    this.pending = [];

    if (this.state.jobId !== jobId || requestedOffset === 0) {
      const combined = pending.length > 0 ? [...lines, ...pending] : [...lines];
      const clamped = combined.length > 0 ? clampLines(combined) : EMPTY_LINES;
      this.offset = Math.max(nextOffset, combined.length);
      this.state = {
        jobId,
        lines: clamped,
        totalLines: Math.max(nextOffset, combined.length),
        lastLine: clamped.at(-1),
      };
      this.emit();
      return;
    }

    const appendedCount = lines.length + pending.length;
    this.offset = Math.max(this.offset, nextOffset);
    if (appendedCount === 0) {
      return;
    }
    const merged = clampLines([...this.state.lines, ...lines, ...pending]);
    this.state = {
      jobId,
      lines: merged,
      totalLines: this.state.totalLines + appendedCount,
      lastLine: merged.at(-1),
    };
    this.emit();
  }

  appendLive(jobId: string, line: string): void {
    if (this.state.jobId !== jobId) {
      return;
    }
    this.pending.push(line);
    this.offset += 1;
    this.scheduleFlush();
  }

  flush(): void {
    this.cancelScheduledFlush();
    if (this.pending.length === 0) {
      return;
    }
    const batch = this.pending;
    this.pending = [];
    const merged = clampLines([...this.state.lines, ...batch]);
    this.state = {
      jobId: this.state.jobId,
      lines: merged,
      totalLines: this.state.totalLines + batch.length,
      lastLine: merged.at(-1),
    };
    this.emit();
  }

  private scheduleFlush(): void {
    if (this.rafId !== null) {
      return;
    }
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      this.rafId = window.requestAnimationFrame(() => {
        this.rafId = null;
        this.flush();
      });
    } else {
      this.flush();
    }
  }

  private cancelScheduledFlush(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

const noopSubscribe = () => () => undefined;
const EMPTY_SNAPSHOT = createEmptyState();

export function useJobLogSnapshot(store?: JobLogStore): JobLogState {
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getSnapshot : () => EMPTY_SNAPSHOT,
    store ? store.getSnapshot : () => EMPTY_SNAPSHOT,
  );
}

export function useJobLastLine(store: JobLogStore, enabled: boolean): string | undefined {
  return useSyncExternalStore(
    enabled ? store.subscribe : noopSubscribe,
    () => (enabled ? store.getSnapshot().lastLine : undefined),
    () => undefined,
  );
}
