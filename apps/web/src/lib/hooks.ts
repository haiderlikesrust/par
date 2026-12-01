'use client';

import { useCallback, useSyncExternalStore } from 'react';

const noop = (): (() => void) => () => undefined;

/** False on the server and during hydration, true afterwards. */
export function useMounted(): boolean {
  return useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );
}

/**
 * The current time, ticking every `everyMs`. Null on the server and during
 * hydration so both renders agree.
 */
export function useNow(everyMs: number): number | null {
  const subscribe = useCallback(
    (onTick: () => void) => {
      const id = setInterval(onTick, everyMs);
      return () => clearInterval(id);
    },
    [everyMs],
  );
  return useSyncExternalStore(
    subscribe,
    () => Math.floor(Date.now() / everyMs) * everyMs,
    () => null,
  );
}
