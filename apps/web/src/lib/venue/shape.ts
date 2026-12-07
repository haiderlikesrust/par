import { coinOf, type MarketSpec } from '@app/shared';

/**
 * The shapes this site turns Orderly's market data into, and the one place
 * that does the turning. Orderly's REST API and its SDK hand over the same
 * rows, so the terminal (which loads the SDK) and every other page (which
 * must not: it is two megabytes) agree on what a market is.
 *
 * Nothing here may import the SDK.
 */

/** Orderly's name for a coin's USDC perpetual: `BTC` → `PERP_BTC_USDC`. */
export const symbolOf = (coin: string): string => `PERP_${coin.trim().toUpperCase()}_USDC`;

/**
 * A market any front end may list. Orderly's list also carries markets that
 * other front ends created for their own users (`PERP_XAUT_USDC_mythos`);
 * those cannot be traded from here.
 */
export const isOpenMarket = (symbol: string): boolean => /^PERP_[A-Z0-9]+_USDC$/.test(symbol);

/** A market as a list shows it. */
export interface Market {
  symbol: string;
  coin: string;
  markPx: number;
  indexPx: number;
  /** Change over 24 hours as a fraction (0.012 is +1.2%). */
  change: number;
  volumeUsd: number;
  openInterestUsd: number;
  /** Funding per period as a fraction. Positive: longs pay shorts. */
  funding: number;
  nextFundingTime: number;
  /** 0 where it is not known yet. */
  maxLeverage: number;
  pxDecimals: number;
}

/** How one market trades: sizes, ticks and the margin it asks for. */
export interface MarketRules extends MarketSpec {
  coin: string;
  priceTick: number;
  sizeTick: number;
  minSize: number;
  maxSize: number;
  /** Smallest order value, in USDC. */
  minNotional: number;
  pxDecimals: number;
  sizeDecimals: number;
  /** Taken from the liquidated size, as a fraction (0.006 is 0.6%). */
  liquidationFee: number;
  fundingHours: number;
  maxLeverage: number;
}

export const num = (v: unknown): number => {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
};

export const decimalsOfTick = (tick: number): number => {
  if (!(tick > 0) || tick >= 1) return 0;
  return Math.min(10, Math.max(0, Math.round(-Math.log10(tick))));
};

/** The fields of one row of Orderly's market rules that are read here. */
export interface RulesRow {
  base_imr?: unknown;
  base_mmr?: unknown;
  imr_factor?: unknown;
  quote_tick?: unknown;
  base_tick?: unknown;
  base_min?: unknown;
  base_max?: unknown;
  min_notional?: unknown;
  std_liquidation_fee?: unknown;
  funding_period?: unknown;
  /** Only the SDK adds these two; without them the tick sizes say the same thing. */
  quote_dp?: unknown;
  base_dp?: unknown;
}

/** Undefined for a row without margin rates: a guess here would size real money. */
export function toRules(symbol: string, s: RulesRow | undefined): MarketRules | undefined {
  if (!s || !(num(s.base_imr) > 0) || !(num(s.base_mmr) > 0)) return undefined;
  const priceTick = num(s.quote_tick);
  const sizeTick = num(s.base_tick);
  const baseImr = num(s.base_imr);
  return {
    symbol,
    coin: coinOf(symbol),
    baseImr,
    baseMmr: num(s.base_mmr),
    imrFactor: num(s.imr_factor),
    priceTick,
    sizeTick,
    minSize: num(s.base_min),
    maxSize: num(s.base_max),
    minNotional: num(s.min_notional),
    pxDecimals: typeof s.quote_dp === 'number' ? s.quote_dp : decimalsOfTick(priceTick),
    sizeDecimals: typeof s.base_dp === 'number' ? s.base_dp : decimalsOfTick(sizeTick),
    liquidationFee: num(s.std_liquidation_fee),
    fundingHours: num(s.funding_period) || 8,
    maxLeverage: Math.round(1 / baseImr),
  };
}
