import type { PositionView, RescueView } from '@app/shared';

/**
 * Which rescues are news. The keeper is asked for its latest rescues every
 * few seconds; only one that was sent since the page last looked, and not
 * long ago, is worth a pop-up.
 */

/** Older than this, a rescue is history: a tab left in the background does not come back to a pile of old news. */
export const FRESH_MS = 3 * 60_000;

export interface LiftNews {
  /** Every sent rescue seen so far, to hand back in at the next look. */
  seen: ReadonlySet<number>;
  /** The new ones, oldest first. */
  fresh: RescueView[];
}

/**
 * `seen` is null at the first look: what is already there then is where the
 * page starts from, not news. A rescue still on its way, and one a rehearsal
 * only would have sent, moved no money yet and is not counted as seen.
 */
export function freshLifts(seen: ReadonlySet<number> | null, items: readonly RescueView[], now: number): LiftNews {
  const next = new Set(seen ?? []);
  const fresh: RescueView[] = [];
  for (const r of items) {
    if (r.status !== 'sent' || next.has(r.id)) continue;
    next.add(r.id);
    if (seen && now - r.ts <= FRESH_MS) fresh.push(r);
  }
  return { seen: next, fresh: fresh.sort((a, b) => a.ts - b.ts || a.id - b.id) };
}

/** Which way the rescued position faces, from the open positions. Null when it is not among them. */
export function sideOf(r: Pick<RescueView, 'address' | 'coin'>, positions: readonly PositionView[]): 'long' | 'short' | null {
  return positions.find((p) => p.address === r.address && p.coin === r.coin)?.side ?? null;
}
