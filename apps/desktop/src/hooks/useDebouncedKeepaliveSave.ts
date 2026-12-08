import { useCallback, useEffect, useMemo, useRef } from "react";

const MAX_KEEPALIVE_BYTES = 48 * 1024;

function canUseKeepalive(payload: unknown): boolean {
  try {
    return JSON.stringify(payload).length <= MAX_KEEPALIVE_BYTES;
  } catch {
    return false;
  }
}

export function useDebouncedKeepaliveSave<T>(
  delayMs: number,
  onSave: (payload: T, keepalive: boolean) => Promise<void> | void,
) {
  const timerRef = useRef<number | null>(null);
  const pendingRef = useRef<T | null>(null);
  const savingRef = useRef<Promise<void> | null>(null);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingRef.current = null;
  }, []);

  const flush = useCallback(async (keepalive = false) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    while (savingRef.current) {
      await savingRef.current;
    }
    const payload = pendingRef.current;
    if (payload === null) {
      return;
    }
    pendingRef.current = null;
    const safeKeepalive = keepalive && canUseKeepalive(payload);
    const saving = Promise.resolve().then(() => onSaveRef.current(payload, safeKeepalive));
    savingRef.current = saving;
    try {
      await saving;
    } finally {
      savingRef.current = null;
    }
  }, []);

  const schedule = useCallback(
    (payload: T) => {
      pendingRef.current = payload;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void flush(false);
      }, delayMs);
    },
    [delayMs, flush],
  );

  useEffect(() => {
    const onPageHide = () => {
      void flush(true);
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      void flush(true);
    };
  }, [flush]);

  return useMemo(() => ({ schedule, flush, cancel }), [schedule, flush, cancel]);
}
