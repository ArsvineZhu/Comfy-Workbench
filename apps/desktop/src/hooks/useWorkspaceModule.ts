import { useEffect, useState } from "react";

export function useWorkspaceModule<T>(load: () => Promise<T>, enabled: boolean): T | undefined {
  const [resolved, setResolved] = useState<{ module: T } | { error: unknown }>();

  useEffect(() => {
    if (!enabled || resolved) return;
    let subscribed = true;
    void load().then(
      (module) => { if (subscribed) setResolved({ module }); },
      (error: unknown) => { if (subscribed) setResolved({ error }); },
    );
    return () => { subscribed = false; };
  }, [enabled, load, resolved]);

  if (resolved && "error" in resolved) throw resolved.error;
  return resolved?.module;
}
