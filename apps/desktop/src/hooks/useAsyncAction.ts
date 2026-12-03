import { useCallback, useState } from "react";
import { errorMessage } from "@/lib/utils";

export function useAsyncAction(onError: (msg: string) => void) {
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const run = useCallback(
    async (key: string, fn: () => Promise<void>) => {
      setBusyKey(key);
      try {
        await fn();
      } catch (err) {
        onError(errorMessage(err));
      } finally {
        setBusyKey(null);
      }
    },
    [onError],
  );

  return { busyKey, isBusy: busyKey !== null, run };
}
