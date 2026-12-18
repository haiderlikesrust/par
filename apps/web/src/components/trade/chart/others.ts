import type { TradeKind, TradeView } from '@app/shared';
import { shortAddr } from '@/lib/format';
import { barEnd, type Bar, type IntervalSpec } from './types';

/**
 * Other traders' trades as blips on the chart: a small dot where a trade of
 * someone else on Liftd happened, green for a long and red for a short, a
 * little bigger for a bigger trade.
 *
 * Everything here is plain data in and plain data out, so it is tested on
 * its own. The chart engine places the dots on screen and draws them; the
 * component above it makes each one something to hover, focus and click.
 */

export interface Blip {
  id: number;
  address: string;
  /** The trader's username, or their address shortened. */
  name: string;
  side: 'long' | 'short';
  /** The colour it is drawn in: a long is up, a short is down. */
  tone: 'up' | 'down';
  kind: TradeKind;
  /** In the coin. */
  size: number;
  px: number;
  /** When the keeper saw it, ms. */
  ts: number;
  valueUsd: number;
  /** Across, in pixels. */
  d: number;
}

/** A blip on a candle: which one (its place on the axis) and when that candle starts, in seconds. */
export interface PlacedBlip extends Blip {
  index: number;
  barTime: number;
}

/** The smallest and the largest a blip is drawn, across, in pixels. */
export const BLIP_MIN = 8;
export const BLIP_MAX = 18;

/** How big a trade's blip is: the smallest at $100 or less, the largest at $100,000 or more, on a log scale between. */
export function blipDiameter(valueUsd: number): number {
  if (!(valueUsd > 0) || !Number.isFinite(valueUsd)) return BLIP_MIN;
  const share = (Math.log10(valueUsd) - 2) / 3;
  return Math.round(BLIP_MIN + Math.min(1, Math.max(0, share)) * (BLIP_MAX - BLIP_MIN));
}

/**
 * The trades in one market as blips, newest first as they came. The wallet
 * looking at the chart is left out: its own trades are its positions and
 * orders, already on screen. `coin` is the market's short name (`BTC`), the
 * same the keeper writes for a trade (`coinOf` of the symbol).
 */
export function blipsOf(trades: readonly TradeView[], coin: string, me: string | null | undefined): Blip[] {
  const market = coin.trim().toUpperCase();
  const mine = me?.trim() || null;
  const out: Blip[] = [];
  for (const t of trades) {
    if (t.coin.toUpperCase() !== market) continue;
    if (mine && t.address === mine) continue;
    if (!(t.px > 0) || !(t.size > 0) || !Number.isFinite(t.ts)) continue;
    const valueUsd = Number.isFinite(t.valueUsd) && t.valueUsd > 0 ? t.valueUsd : t.size * t.px;
    out.push({
      id: t.id,
      address: t.address,
      name: t.username?.trim() || shortAddr(t.address, 4, 4),
      side: t.side,
      tone: t.side === 'long' ? 'up' : 'down',
      kind: t.kind,
      size: t.size,
      px: t.px,
      ts: t.ts,
      valueUsd,
      d: blipDiameter(valueUsd),
    });
  }
  return out;
}

/**
 * Each blip on the candle that holds its moment: the last candle that starts
 * at or before it, if the trade happened before that candle closed. A trade
 * older than the candles loaded, or newer than the newest one, is left off
 * until the candle it belongs to is there.
 */
export function placeBlips(blips: readonly Blip[], bars: readonly Bar[], spec: IntervalSpec): PlacedBlip[] {
  const n = bars.length;
  if (n === 0 || blips.length === 0) return [];
  const out: PlacedBlip[] = [];
  for (const b of blips) {
    const t = b.ts / 1000;
    if (t < bars[0]!.t) continue;
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bars[mid]!.t <= t) lo = mid;
      else hi = mid - 1;
    }
    const bar = bars[lo]!;
    if (t >= barEnd(bar.t, spec)) continue;
    out.push({ ...b, index: lo, barTime: bar.t });
  }
  return out;
}

const KIND_WORDS: Record<TradeKind, string> = { open: 'Opened', increase: 'Added to', reduce: 'Reduced', close: 'Closed' };

/** "Opened a long", "Reduced a short": what the trade was, in words. */
export function blipAction(b: Pick<Blip, 'kind' | 'side'>): string {
  return `${KIND_WORDS[b.kind] ?? 'Traded'} a ${b.side}`;
}
