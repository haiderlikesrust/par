import type { CrossSnapshot } from './risk';

/**
 * How the exchange (Orderly) turns positions into margin requirements.
 *
 * These are Orderly's published formulas. Run against live accounts they
 * reproduce its own per-position rates exactly and its liquidation prices to
 * within a hundredth of a percent, so the keeper can size a top-up from what
 * anyone can read, without trusting a figure that resting orders could move.
 */

/** A market's margin rules. */
export interface MarketSpec {
  /** The exchange's own name for the market, for example `PERP_BTC_USDC`. */
  symbol: string;
  /** Initial margin rate at the market's maximum leverage (0.01 is 100×). */
  baseImr: number;
  /** Maintenance margin rate for ordinary sizes (0.006 is 0.6%). */
  baseMmr: number;
  /** Raises both rates for very large positions. */
  imrFactor: number;
  /**
   * What a liquidation costs the trader on top of the price move, as a share
   * of the liquidated notional (0.006 is 0.6%). Left out where the exchange
   * gives none; a refund then counts no fee.
   */
  liquidationFee?: number;
}

/** One open position, as the exchange reports it. */
export interface OpenPosition {
  symbol: string;
  /** Signed size in the coin: positive long, negative short. */
  qty: number;
  /** Mark price. */
  markPx: number;
  /** Average entry price, where known. */
  entryPx: number | null;
  /** The trader's leverage setting for this market. */
  leverage: number;
  margin: 'cross' | 'isolated';
}

/** `PERP_BTC_USDC` → `BTC`. Anything in another form is returned as it is. */
export function coinOf(symbol: string): string {
  const m = /^PERP_(.+)_[A-Z0-9]+$/.exec(symbol);
  return m?.[1] ?? symbol;
}

/** The market's highest leverage setting. */
export function maxLeverageOf(spec: MarketSpec): number {
  return spec.baseImr > 0 ? Math.round(1 / spec.baseImr) : 1;
}

export const positionNotional = (p: Pick<OpenPosition, 'qty' | 'markPx'>): number => Math.abs(p.qty) * p.markPx;

/**
 * Initial margin rate of one position: the trader's own setting, never below
 * the market's base rate, and higher still for very large size.
 */
export function imrFor(spec: MarketSpec, notional: number, leverage: number): number {
  const own = leverage > 0 ? 1 / leverage : 1;
  return Math.max(own, spec.baseImr, spec.imrFactor * Math.abs(notional) ** 0.8);
}

/** Maintenance margin rate of one position. Does not depend on the leverage setting. */
export function mmrFor(spec: MarketSpec, notional: number): number {
  if (!(spec.baseImr > 0)) return spec.baseMmr;
  return Math.max(spec.baseMmr, (spec.baseMmr / spec.baseImr) * spec.imrFactor * Math.abs(notional) ** 0.8);
}

/**
 * The cross account as the four numbers the risk maths needs.
 *
 * `accountValue` is the collateral the exchange counts towards margin
 * (balance plus unrealised PnL, after its own haircuts on anything that is
 * not USDC): its margin ratio times total notional. Isolated positions are
 * left out: they have their own margin and a top-up cannot reach them.
 *
 * Returns null when a market's rules are not known, because a guess here
 * would size real money.
 */
export function crossSnapshot(
  accountValue: number,
  positions: OpenPosition[],
  specOf: (symbol: string) => MarketSpec | undefined,
): CrossSnapshot | null {
  let maintenanceMargin = 0;
  let initialMargin = 0;
  let notional = 0;
  for (const p of positions) {
    if (p.margin !== 'cross' || p.qty === 0) continue;
    const spec = specOf(p.symbol);
    if (!spec) return null;
    const n = positionNotional(p);
    maintenanceMargin += n * mmrFor(spec, n);
    initialMargin += n * imrFor(spec, n, p.leverage);
    notional += n;
  }
  return { accountValue, maintenanceMargin, initialMargin, notional };
}

/**
 * The mark price at which the account would be liquidated if only this
 * position's market moved. Null when the position cannot take the account
 * there (a size of zero).
 */
export function liquidationPrice(s: CrossSnapshot, p: Pick<OpenPosition, 'qty' | 'markPx'>, mmr: number): number | null {
  return priceAtBuffer(s, p, mmr, 0);
}

/**
 * The mark price at which the account would have exactly `buffer` of room
 * left (a fraction of notional: 0.012 is 1.2%), if only this position's
 * market moved. A buffer of zero is the liquidation price; the rescue trigger
 * gives the price at which the pool steps in. Null for a size of zero.
 */
export function priceAtBuffer(
  s: CrossSnapshot,
  p: Pick<OpenPosition, 'qty' | 'markPx'>,
  mmr: number,
  buffer: number,
): number | null {
  const denom = Math.abs(p.qty) * (mmr + buffer) - p.qty;
  if (denom === 0) return null;
  return Math.max(0, p.markPx + (s.accountValue - s.maintenanceMargin - buffer * s.notional) / denom);
}

/**
 * The highest leverage setting at which a top-up could still restore
 * `minRestored` of room (a fraction of notional) on a position of this size.
 * Above it the margin the position requires sits too close to the level at
 * which it is liquidated, and the position is left to refunds. Returns the
 * market's maximum when there is room at every setting, or no such rule.
 */
export function rescueLeverageCap(spec: MarketSpec, minRestored: number, notional = 0): number {
  const max = maxLeverageOf(spec);
  if (!(minRestored > 0)) return max;
  const mmr = mmrFor(spec, notional);
  // What the market requires whatever the setting. If that alone leaves the room, every setting does.
  const floor = Math.max(spec.baseImr, spec.imrFactor * Math.abs(notional) ** 0.8);
  if (floor - mmr >= minRestored) return max;
  // Settings are whole numbers; the nudge keeps an exact answer (1 / 0.02) from rounding down to 49.
  return Math.max(1, Math.min(max, Math.floor(1 / (mmr + minRestored) + 1e-9)));
}

/** Share of cross notional in covered coins, 0..1 (1 with no positions). `*` covers every market. */
export function coveredCrossShare(positions: OpenPosition[], coveredCoins: string[]): number {
  if (coveredCoins.includes('*')) return 1;
  const covered = new Set(coveredCoins);
  let total = 0;
  let inCovered = 0;
  for (const p of positions) {
    if (p.margin !== 'cross') continue;
    const n = positionNotional(p);
    total += n;
    if (covered.has(coinOf(p.symbol))) inCovered += n;
  }
  return total > 0 ? inCovered / total : 1;
}
