import { useCallback, useState } from "react";
import { errorMessage } from "@/lib/utils";

export function useAsyncAction(onError: (msg: string) => void) {
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const run = useCallback(
    async <T = void>(key: string, fn: () => Promise<T>, options?: { rethrow?: boolean }): Promise<T | undefined> => {
      setBusyKey(key);
      try {
        return await fn();
      } catch (err) {
        onError(errorMessage(err));
        if (options?.rethrow) {
          throw err;
        }
        return undefined;
      } finally {
        setBusyKey(null);
      }
    },
    [onError],
  );

  return { busyKey, isBusy: busyKey !== null, run };
}
