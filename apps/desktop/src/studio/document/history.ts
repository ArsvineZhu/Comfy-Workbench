export interface EditHistory<T> {
  past: T[];
  present: T;
  future: T[];
}

export function createHistory<T>(initial: T): EditHistory<T> {
  return { past: [], present: initial, future: [] };
}

export function pushHistory<T>(history: EditHistory<T>, next: T, maxDepth = 60): EditHistory<T> {
  const past = [...history.past, history.present];
  if (past.length > maxDepth) {
    past.shift();
  }
  return { past, present: next, future: [] };
}

export function undoHistory<T>(history: EditHistory<T>): EditHistory<T> {
  if (history.past.length === 0) {
    return history;
  }
  const previous = history.past.at(-1);
  if (previous === undefined) {
    return history;
  }
  return {
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future],
  };
}

export function redoHistory<T>(history: EditHistory<T>): EditHistory<T> {
  const [next, ...rest] = history.future;
  if (next === undefined) {
    return history;
  }
  return {
    past: [...history.past, history.present],
    present: next,
    future: rest,
  };
}
