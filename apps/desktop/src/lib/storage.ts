function getStorage(kind: "local" | "session"): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return kind === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

export function readStorage(key: string, kind: "local" | "session" = "local"): string | null {
  const store = getStorage(kind);
  if (!store) {
    return null;
  }
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string, kind: "local" | "session" = "local"): void {
  const store = getStorage(kind);
  if (!store) {
    return;
  }
  try {
    store.setItem(key, value);
  } catch {
    // Ignore quota or sandboxed storage errors.
  }
}

export function readStorageJson<T>(key: string, fallback: T, kind: "local" | "session" = "local"): T {
  const raw = readStorage(key, kind);
  if (!raw) {
    return fallback;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

export function writeStorageJson(key: string, value: unknown, kind: "local" | "session" = "local"): void {
  writeStorage(key, JSON.stringify(value), kind);
}
