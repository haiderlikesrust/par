'use client';

import { useMemo } from 'react';
import { imrFor, maxLeverageOf, mmrFor, rescueLeverageCap, triggerBufferOf, type MarketSpec, type ProtectionConfig, type Reach } from '@app/shared';
import { DEFAULT_COIN } from '@/lib/env';
import { useRules, type Rules } from '@/lib/rules';
import { usePublicRules } from './public';
import { symbolOf, type MarketRules } from './shape';

/**
 * What the pool can do at each leverage setting, worked out from the two
 * things that decide it: the market's margin rates (Orderly's) and the rule
 * set (the keeper's). Every page that explains the product reads it from here,
 * the docs included, so none of them types "33×" or "0.6%" by hand and no two
 * of them can disagree.
 */

/**
 * Bitcoin's margin rates on Orderly, used until its market list has loaded
 * and if it cannot be reached. Ethereum and Solana carry the same base rates.
 */
export const STAND_IN_SPEC: MarketSpec & { liquidationFee: number } = {
  symbol: symbolOf('BTC'),
  baseImr: 0.01,
  baseMmr: 0.006,
  imrFactor: 9.1e-8,
  liquidationFee: 0.006,
};
const STAND_IN_COINS = new Set(['BTC', 'ETH', 'SOL']);

export interface ReachFigures {
  /** The market the figures are for: the first covered one. */
  coin: string;
  /** Covered markets as the rule set lists them. Empty when every market is covered. */
  coins: string[];
  /** The covered markets that share this one's margin rates, so the same leverage figures hold for them. */
  sameAs: string[];
  everyMarket: boolean;
  spec: MarketSpec;
  /** Orderly's own row for the market, once its list has loaded. */
  market: MarketRules | undefined;
  /** False while the stand-in rates are in use. */
  live: boolean;
  maxLeverage: number;
  /** The least margin a position is opened with at the market's highest setting, as a fraction of its size. */
  imr: number;
  /** The margin at which a position is liquidated, as a fraction of its size. */
  mmr: number;
  /** Taken from the liquidated size, as a fraction. */
  liquidationFee: number;
  /** False when the rule set has switched the room check off. */
  roomRule: boolean;
  /** The highest setting at which a rescue is still sent. Equal to `maxLeverage` when it always is. */
  rescueCap: number;
  /** The highest setting at which a rescue can restore the whole target. */
  fullCap: number;
  /** True when some settings on this market are refund only. */
  hasRefundOnly: boolean;
}

/** The figures for a rule set, given a way to look up Orderly's row for a market. */
export function reachFigures(
  cfg: ProtectionConfig,
  rulesOf: (coinOrSymbol: string) => MarketRules | undefined,
): ReachFigures {
  const coins = cfg.coveredCoins.filter((c) => c !== '*');
  const everyMarket = cfg.coveredCoins.includes('*');
  const coin = coins[0] ?? DEFAULT_COIN;
  const found = rulesOf(coin);
  const spec: MarketSpec = found ?? { ...STAND_IN_SPEC, symbol: symbolOf(coin) };
  const maxLeverage = maxLeverageOf(spec);
  const rescueCap = rescueLeverageCap(spec, cfg.minRestoredBufferPct / 100);
  // With every market covered there is no list to go through: the three majors are the ones to name.
  const sameAs = (everyMarket ? [...STAND_IN_COINS] : coins).filter((c) => {
    if (c === coin) return true;
    const other = rulesOf(c);
    // Before the list has loaded only the three majors are known to match the stand-in.
    if (!found || !other) return !found && STAND_IN_COINS.has(coin) && STAND_IN_COINS.has(c);
    return other.baseImr === found.baseImr && other.baseMmr === found.baseMmr;
  });
  return {
    coin,
    coins,
    sameAs: sameAs.length > 0 ? sameAs : [coin],
    everyMarket,
    spec,
    market: found,
    live: !!found,
    maxLeverage,
    imr: imrFor(spec, 0, maxLeverage),
    mmr: mmrFor(spec, 0),
    liquidationFee: found?.liquidationFee ?? STAND_IN_SPEC.liquidationFee,
    roomRule: cfg.minRestoredBufferPct > 0,
    rescueCap,
    fullCap: Math.min(rescueCap, rescueLeverageCap(spec, cfg.targetBufferPct / 100)),
    hasRefundOnly: rescueCap < maxLeverage,
  };
}

export interface ReachRules extends ReachFigures {
  cfg: ProtectionConfig;
  rules: Rules;
}

export function useReachRules(): ReachRules {
  const rules = useRules();
  const { rulesOf } = usePublicRules();
  const { cfg } = rules;
  return useMemo(() => ({ ...reachFigures(cfg, rulesOf), cfg, rules }), [cfg, rules, rulesOf]);
}

/** The margin picture of a fresh position at one leverage setting, in fractions of its size. */
export interface LeverageRoom {
  leverage: number;
  /** What the trader posts: the margin the position must hold. */
  margin: number;
  /** How far the price can run against it before liquidation. */
  toLiquidation: number;
  /** The most a top-up could restore: the gap between the margin it must hold and the margin it is liquidated at. */
  restorable: number;
  /** What a rescue would restore: that gap, up to the target. Zero when no rescue is sent. */
  restored: number;
  reach: Exclude<Reach, 'none'>;
  /** How far from liquidation the pool steps in at this setting. Closer than the rule's own figure where a top-up has little to restore. */
  line: number;
  /** True when a position opened with only its required margin is already inside the Mayday line. */
  opensPastLine: boolean;
}

export function roomFor(
  f: Pick<ReachFigures, 'spec' | 'mmr' | 'rescueCap'>,
  cfg: ProtectionConfig,
  leverage: number,
): LeverageRoom {
  const margin = imrFor(f.spec, 0, leverage);
  const restorable = Math.max(0, margin - f.mmr);
  const reach = leverage <= f.rescueCap ? 'rescue' : 'refund';
  const line = triggerBufferOf(restorable, cfg);
  return {
    leverage,
    margin,
    toLiquidation: restorable,
    restorable,
    restored: reach === 'rescue' ? Math.min(restorable, cfg.targetBufferPct / 100) : 0,
    reach,
    line,
    opensPastLine: restorable <= line,
  };
}

export const roomAt = (r: ReachRules, leverage: number): LeverageRoom => roomFor(r, r.cfg, leverage);

/**
 * The position size above which Orderly raises a market's margin rates with
 * size. Up to it the base rates apply. Infinite where the market sets no size factor.
 */
export function ratesRiseFrom(spec: MarketSpec): number {
  if (!(spec.imrFactor > 0) || !(spec.baseImr > 0)) return Number.POSITIVE_INFINITY;
  // Both rates follow imrFactor × size^0.8 once that passes the base initial rate.
  return (spec.baseImr / spec.imrFactor) ** 1.25;
}

/**
 * The lowest leverage setting at which a position opened with only its
 * required margin starts inside the trigger. Null when no setting does.
 */
export function opensInsideFrom(f: Pick<ReachFigures, 'mmr' | 'maxLeverage'>, cfg: ProtectionConfig): number | null {
  // With no least room in force the line moves in with the leverage, so no setting opens inside it.
  if (!(cfg.minRestoredBufferPct > 0)) return null;
  const from = Math.ceil(1 / (f.mmr + cfg.triggerBufferPct / 100) - 1e-9);
  return from >= 1 && from <= f.maxLeverage ? from : null;
}

/** "BTC, ETH and SOL". */
export function listCoins(coins: string[]): string {
  if (coins.length <= 1) return coins[0] ?? '';
  return `${coins.slice(0, -1).join(', ')} and ${coins[coins.length - 1]}`;
}
