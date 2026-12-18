/*
 * What changed in a position between two looks.
 *
 * The exchange does not publish anyone's fills. What it does publish is every
 * open position, and the keeper reads that list every few seconds. So a
 * "trade" here is the net change between two looks: opened, made larger, made
 * smaller, closed. Several fills in a row can show as one row, and a position
 * opened and closed between two looks is never seen at all.
 *
 * The price of an open or an increase is worked out from the position's
 * average entry price, which is the price actually paid. A reduction or a
 * close has no such figure, so it is valued at the mark price of the look:
 * close to the fill, not it. Each row says which of the two it carries.
 *
 * Nothing here decides anything about money: it is a record for the explorer.
 */

export type TradeKind = 'open' | 'increase' | 'reduce' | 'close';

/** A position as one look saw it. */
export interface Leg {
  /** Signed size in the coin: positive long, negative short. */
  qty: number;
  entryPx: number | null;
  markPx: number;
  leverage: number | null;
  margin: 'cross' | 'isolated';
}

export interface TradeDraft {
  kind: TradeKind;
  side: 'long' | 'short';
  /** How much the position changed by, unsigned. */
  qty: number;
  px: number;
  /** True when `px` comes from the average entry price; false when it is the mark. */
  pxExact: boolean;
  /** The size afterwards, unsigned. */
  qtyAfter: number;
  /** On the part closed, before fees and funding. Null for an open or an increase, or with no entry price. */
  pnl: number | null;
  leverage: number | null;
  margin: 'cross' | 'isolated';
}

/** Sizes closer than this, as a share of the larger, are the same size. */
const SAME = 1e-9;

const good = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

const sideOf = (qty: number): 'long' | 'short' => (qty >= 0 ? 'long' : 'short');

/** Profit on `qty` closed at `px`, measured from the average entry. */
function pnlOf(side: 'long' | 'short', entryPx: number | null, px: number, qty: number): number | null {
  if (!good(entryPx)) return null;
  return (side === 'long' ? px - entryPx : entryPx - px) * qty;
}

function opened(next: Leg): TradeDraft {
  const qty = Math.abs(next.qty);
  const exact = good(next.entryPx);
  return {
    kind: 'open',
    side: sideOf(next.qty),
    qty,
    px: exact ? (next.entryPx as number) : next.markPx,
    pxExact: exact,
    qtyAfter: qty,
    pnl: null,
    leverage: next.leverage,
    margin: next.margin,
  };
}

function closed(prev: Leg, px: number, kind: 'close' | 'reduce', qty: number, qtyAfter: number): TradeDraft {
  const side = sideOf(prev.qty);
  return { kind, side, qty, px, pxExact: false, qtyAfter, pnl: pnlOf(side, prev.entryPx, px, qty), leverage: prev.leverage, margin: prev.margin };
}

/**
 * The trades between two looks at one position of one wallet. `prev` is null
 * the first time the position is seen; `next` is null once it is gone. An
 * empty list when the size did not change, or a figure is not a usable number.
 */
export function tradesBetween(prev: Leg | null, next: Leg | null): TradeDraft[] {
  const prevQty = prev && Number.isFinite(prev.qty) ? Math.abs(prev.qty) : 0;
  const nextQty = next && Number.isFinite(next.qty) ? Math.abs(next.qty) : 0;
  const had = prev !== null && prevQty > 0;
  const has = next !== null && nextQty > 0;

  if (!had && !has) return [];
  if (!had) return good((next as Leg).markPx) || good((next as Leg).entryPx) ? [opened(next as Leg)] : [];
  if (!has) {
    // Gone: valued at the last mark the keeper saw for it.
    return good((prev as Leg).markPx) ? [closed(prev as Leg, (prev as Leg).markPx, 'close', prevQty, 0)] : [];
  }

  const p = prev as Leg;
  const n = next as Leg;
  if (!good(n.markPx)) return [];

  // The other side: the old position was closed and a new one opened.
  if (Math.sign(p.qty) !== Math.sign(n.qty)) return [closed(p, n.markPx, 'close', prevQty, 0), opened(n)];

  const larger = Math.max(prevQty, nextQty);
  const change = nextQty - prevQty;
  if (Math.abs(change) <= larger * SAME) return [];

  if (change > 0) {
    // What was paid for the part added, from how far it moved the average entry price.
    let px = n.markPx;
    let exact = false;
    if (good(p.entryPx) && good(n.entryPx)) {
      const paid = (n.entryPx * nextQty - p.entryPx * prevQty) / change;
      // A figure far from the mark is the exchange rounding its average, not a price.
      if (Number.isFinite(paid) && paid > n.markPx * 0.5 && paid < n.markPx * 2) {
        px = paid;
        exact = true;
      }
    }
    return [{ kind: 'increase', side: sideOf(n.qty), qty: change, px, pxExact: exact, qtyAfter: nextQty, pnl: null, leverage: n.leverage, margin: n.margin }];
  }

  return [closed(p, n.markPx, 'reduce', -change, nextQty)];
}
