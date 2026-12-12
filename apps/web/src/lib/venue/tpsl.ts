/**
 * The sums behind a take-profit and a stop-loss, kept apart from the screens
 * that show them. Orderly decides what it accepts; these only say, before the
 * order is sent, what a price would mean in dollars.
 */

/** Keeps a typed amount to digits and one point, with no more decimals than the market takes. */
export function cleanAmount(raw: string, decimals: number): string {
  const s = raw.replace(/,/g, '.').replace(/[^\d.]/g, '');
  const [whole = '', ...rest] = s.split('.');
  if (rest.length === 0) return whole;
  const frac = rest.join('').slice(0, Math.max(0, decimals));
  return decimals > 0 ? `${whole}.${frac}` : whole;
}

/**
 * What a position of `qty` coins opened at `entryPx` makes (positive) or loses
 * (negative), in dollars, if it is closed at `px`. Before fees and funding,
 * and before the slippage of the market order that closes it. Null while any
 * of the three is missing.
 */
export function pnlAt(long: boolean, entryPx: number, px: number, qty: number): number | null {
  if (!(entryPx > 0) || !(px > 0) || !(qty > 0)) return null;
  if (!Number.isFinite(entryPx) || !Number.isFinite(px) || !Number.isFinite(qty)) return null;
  return (long ? px - entryPx : entryPx - px) * qty;
}

/**
 * True when a stop-loss sits at or beyond the liquidation price: the position
 * would be liquidated before the stop is reached, so the stop protects nothing.
 */
export function stopPastLiquidation(long: boolean, stopPx: number, liqPx: number | null | undefined): boolean {
  if (!(stopPx > 0) || liqPx == null || !(liqPx > 0)) return false;
  return long ? stopPx <= liqPx : stopPx >= liqPx;
}

/**
 * Which side of the price a trigger has to be on, said before Orderly says it:
 * a take-profit on the winning side, a stop-loss on the losing side. Null when
 * the trigger is fine, or when there is nothing to judge yet.
 */
export function triggerProblem(kind: 'tp' | 'sl', long: boolean, refPx: number, px: number): string | null {
  if (!(refPx > 0) || !(px > 0)) return null;
  const mustBeAbove = kind === 'tp' ? long : !long;
  if (mustBeAbove ? px > refPx : px < refPx) return null;
  const name = kind === 'tp' ? 'take profit' : 'stop loss';
  return `For a ${long ? 'long' : 'short'}, the ${name} has to be ${mustBeAbove ? 'above' : 'below'} the price.`;
}
