'use client';

import { getTrades, useKeeperQuery } from '@/lib/keeper';

/** How many of the newest trades are asked for: the most the keeper hands out at once. */
const LIMIT = 200;

/**
 * The newest page. The keeper reads a cursor as "older than this id", so 0
 * would be an empty page; the largest safe id is the same as leaving it out.
 */
const NEWEST = Number.MAX_SAFE_INTEGER;

/**
 * Everyone's newest trades, as the keeper recorded them, for the chart's
 * blips. Nothing is asked while the blips are switched off. While they are
 * on, it asks again every five seconds (the keeper keeps its answer for three).
 */
export function useOthersTrades(on: boolean) {
  return useKeeperQuery({
    queryKey: ['keeper', 'trades', 'chart', LIMIT],
    queryFn: () => getTrades(null, NEWEST, LIMIT),
    enabled: on,
    refetchInterval: on ? 5_000 : false,
    placeholderData: (prev) => prev,
  });
}
