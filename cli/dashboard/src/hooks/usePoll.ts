// src/hooks/usePoll.ts — Generic polling hook.
import { useEffect, useCallback } from "react";

export function usePoll(
  fn: () => Promise<void>,
  intervalMs: number,
  deps: unknown[],
) {
  const stableFn = useCallback(fn, deps);

  useEffect(() => {
    // A previous binding's unresolved promise cannot own this effect's first tick.
    let disposed = false, inFlight = false, queued = false;
    const tick = async () => {
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      try {
        await stableFn();
      } finally {
        inFlight = false;
        if (queued && !disposed) {
          queued = false;
          void tick();
        }
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), intervalMs);
    return () => {
      disposed = true;
      queued = false;
      clearInterval(timer);
    };
  }, [stableFn, intervalMs]);
}
