export interface DraftHistory<T> {
  readonly past: readonly T[];
  readonly present: T;
  readonly future: readonly T[];
}

const DEFAULT_MAX_DEPTH = 64;

export function createDraftHistory<T>(initial: T): DraftHistory<T> {
  return { past: [], present: initial, future: [] };
}

export function pushDraftHistory<T>(
  history: DraftHistory<T>,
  next: T,
  maxDepth = DEFAULT_MAX_DEPTH,
): DraftHistory<T> {
  if (Object.is(history.present, next)) return history;
  const nextPast = [...history.past, history.present];
  if (nextPast.length > maxDepth) nextPast.splice(0, nextPast.length - maxDepth);
  return { past: nextPast, present: next, future: [] };
}

export function undoDraftHistory<T>(history: DraftHistory<T>): DraftHistory<T> {
  if (history.past.length === 0) return history;
  const previous = history.past[history.past.length - 1];
  if (previous === undefined) return history;
  return {
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future],
  };
}

export function redoDraftHistory<T>(history: DraftHistory<T>): DraftHistory<T> {
  if (history.future.length === 0) return history;
  const [next, ...restFuture] = history.future;
  if (next === undefined) return history;
  return { past: [...history.past, history.present], present: next, future: restFuture };
}

export function canUndoDraft<T>(history: DraftHistory<T> | null): boolean {
  return Boolean(history && history.past.length > 0);
}

export function canRedoDraft<T>(history: DraftHistory<T> | null): boolean {
  return Boolean(history && history.future.length > 0);
}
