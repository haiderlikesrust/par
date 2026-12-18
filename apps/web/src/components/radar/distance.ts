import type { PositionView } from '@app/shared';
import { fmtPct } from '@/lib/format';

/**
 * How far a position is from liquidation, as the live page and the account
 * page both draw it: one scale from liquidation (0) to safe (1), in three
 * zones. Rose up to the lift line, butter while it is close, mint beyond.
 *
 * The zones sit where the health meter puts its own (the lift line at
 * `LINE_AT`, the end of the warm zone at 1.8 times that), so a position reads
 * the same on the strip and on its meter.
 */

/** One position, named the same way by the strip, the list and the account page. */
export const positionKey = (p: Pick<PositionView, 'address' | 'coin' | 'margin' | 'side'>): string =>
  `${p.address}:${p.coin}:${p.margin}:${p.side}`;

/** Positions this close to liquidation, in percent, are close. Inside the lift line they are in danger. */
export const NEAR_PCT = 5;

/** Percent from liquidation at which a position reaches the safe end. Anything further sits there too. */
export const FAR_PCT = 50;

/** Where the lift line sits on the scale. */
export const LINE_AT = 0.2;

/** Where "close" ends on the scale: the health meter's warm zone ends at 1.8 times its line. */
const NEAR_AT = LINE_AT * 1.8;

/** How far out "close" reaches, for a given lift line. */
export const nearOf = (line: number): number => Math.max(NEAR_PCT, line * 1.5);

/** A share of the way between two distances, on a log scale: the first few percent get more room. */
const along = (d: number, from: number, to: number): number =>
  Math.min(1, Math.max(0, (Math.log1p(d) - Math.log1p(from)) / (Math.log1p(to) - Math.log1p(from))));

/**
 * Where a distance from liquidation sits on the scale: 0 at liquidation, 1
 * at `FAR_PCT` or beyond. Rounded, so the server and the browser agree on
 * the last digit of a logarithm.
 */
export function placeOf(distancePct: number, line: number): number {
  const d = Math.min(FAR_PCT, Math.max(0, distancePct));
  const near = nearOf(line);
  const at =
    d <= line
      ? LINE_AT * along(d, 0, line)
      : d <= near
        ? LINE_AT + (NEAR_AT - LINE_AT) * along(d, line, near)
        : NEAR_AT + (1 - NEAR_AT) * along(d, near, FAR_PCT);
  return Math.round(at * 10_000) / 10_000;
}

export type Zone = 'danger' | 'close' | 'clear';

/** Inside the lift line, close to it, or further. Null with no liquidation price. */
export function zoneOf(distancePct: number | null, line: number): Zone | null {
  if (distancePct == null) return null;
  if (distancePct <= line) return 'danger';
  if (distancePct <= nearOf(line)) return 'close';
  return 'clear';
}

/** The zone as the colour of a figure on white. */
export const ZONE_TEXT: Record<Zone, string> = {
  danger: 'text-down',
  close: 'text-warn',
  clear: 'text-ink-100',
};

export const zoneText = (distancePct: number | null, line: number): string => {
  const z = zoneOf(distancePct, line);
  return z ? ZONE_TEXT[z] : 'text-ink-500';
};

/** "0.45%", "12.3%", or a dash with no liquidation price. */
export const fmtDistance = (d: number | null): string => (d == null ? '—' : fmtPct(d, d < 10 ? 2 : 1));

/** "Long 20×", "Short". */
export const sideText = (p: Pick<PositionView, 'side' | 'leverage'>): string =>
  `${p.side === 'long' ? 'Long' : 'Short'}${p.leverage != null ? ` ${p.leverage}×` : ''}`;
