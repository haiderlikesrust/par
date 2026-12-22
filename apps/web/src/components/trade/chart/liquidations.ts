import type { PositionView } from '@app/shared';

/**
 * The liquidation map: where the open positions of other traders on Liftd
 * would be liquidated, added up price by price, so the places where many of
 * them bunch together stand out.
 *
 * Plain data in and plain data out, so it is tested on its own. The chart
 * decides how finely prices are grouped (by how far it is zoomed) and draws
 * the bars.
 */

export interface LiqLevel {
  /** The exchange's liquidation price at the keeper's last look. */
  px: number;
  /** That price as a share of the mark price at the same look: 0.97 is 3% below. Null when the mark was not known. */
  ofMark: number | null;
  side: 'long' | 'short';
  valueUsd: number;
  /** Whether the pool can top this one up before it gets there. */
  rescuable: boolean;
}

/** A group of liquidation prices next to each other: one bar of the map. */
export interface LiqBucket {
  lo: number;
  hi: number;
  longUsd: number;
  shortUsd: number;
  totalUsd: number;
  /** How many positions. */
  count: number;
  /** How many of them the pool can top up first. */
  rescuable: number;
}

/**
 * The positions in one market that have a liquidation price. The wallet
 * looking at the chart is left out: its own is already drawn as a line.
 */
export function liqLevelsOf(positions: readonly PositionView[], coin: string, me: string | null | undefined): LiqLevel[] {
  const market = coin.trim().toUpperCase();
  const mine = me?.trim() || null;
  const out: LiqLevel[] = [];
  for (const p of positions) {
    if (p.coin.toUpperCase() !== market) continue;
    if (mine && p.address === mine) continue;
    if (p.liqPx == null || !(p.liqPx > 0) || !Number.isFinite(p.liqPx) || !(p.valueUsd > 0)) continue;
    out.push({
      px: p.liqPx,
      ofMark: p.markPx != null && p.markPx > 0 ? p.liqPx / p.markPx : null,
      side: p.side,
      valueUsd: p.valueUsd,
      rescuable: p.reach === 'rescue',
    });
  }
  return out;
}

/**
 * Sample positions are priced in a made-up market, so their own prices can be
 * far from the candles. Each is moved to the same distance from the price on
 * the chart. Never used for real positions.
 */
export function atChartPrice(levels: readonly LiqLevel[], price: number): LiqLevel[] {
  if (!(price > 0)) return [];
  return levels.flatMap((l) => (l.ofMark == null ? [] : [{ ...l, px: l.ofMark * price }]));
}

/** The round number at or above `raw`: 1, 2, 2.5 or 5 times a power of ten. */
export function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 0;
  const power = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5]) if (raw <= m * power * (1 + 1e-9)) return m * power;
  return 10 * power;
}

/** The levels grouped into steps of one size, lowest price first. Steps with nothing in them are left out. */
export function bucketLiquidations(levels: readonly LiqLevel[], step: number): LiqBucket[] {
  if (!(step > 0) || !Number.isFinite(step)) return [];
  const byIndex = new Map<number, LiqBucket>();
  for (const l of levels) {
    const i = Math.floor(l.px / step + 1e-9);
    let b = byIndex.get(i);
    if (!b) {
      b = { lo: i * step, hi: (i + 1) * step, longUsd: 0, shortUsd: 0, totalUsd: 0, count: 0, rescuable: 0 };
      byIndex.set(i, b);
    }
    if (l.side === 'long') b.longUsd += l.valueUsd;
    else b.shortUsd += l.valueUsd;
    b.totalUsd += l.valueUsd;
    b.count++;
    if (l.rescuable) b.rescuable++;
  }
  return [...byIndex.values()].sort((a, b) => a.lo - b.lo);
}

/** What the whole map adds up to, by side. */
export function liqTotals(levels: readonly LiqLevel[]): { longUsd: number; shortUsd: number } {
  let longUsd = 0;
  let shortUsd = 0;
  for (const l of levels) {
    if (l.side === 'long') longUsd += l.valueUsd;
    else shortUsd += l.valueUsd;
  }
  return { longUsd, shortUsd };
}
