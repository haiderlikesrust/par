'use client';

import { useMemo } from 'react';
import type { ProtectionConfig } from '@app/shared';
import { usePublicRules } from '@/lib/venue/public';
import {
  listCoins,
  opensInsideFrom,
  ratesRiseFrom,
  reachFigures,
  roomFor,
  STAND_IN_SPEC,
  type LeverageRoom,
  type ReachFigures,
} from '@/lib/venue/reach';
import type { MarketRules } from '@/lib/venue/shape';
import type { Rules } from './rules';

/**
 * The market figures the docs quote. They are the same figures the landing
 * page and the terminal use (`@/lib/venue/reach`), with the two things only
 * the docs need: the covered markets in words, and Orderly's own row.
 */

export { listCoins, opensInsideFrom, ratesRiseFrom };
export type { LeverageRoom };

/** Bitcoin's margin rates on Orderly, for an example before the live list has loaded. */
export const EXAMPLE_SPEC = STAND_IN_SPEC;

export interface DocMarket extends ReachFigures {
  /** The markets the figures hold for, in words: "BTC, ETH and SOL". */
  ratesFor: string;
  /** Orderly's own row for the market, once its list has loaded. */
  rules: MarketRules | undefined;
}

export function useDocMarket(r: Rules): DocMarket {
  const { rulesOf } = usePublicRules();
  const { cfg } = r;
  return useMemo(() => {
    const figures = reachFigures(cfg, rulesOf);
    return { ...figures, ratesFor: listCoins(figures.sameAs), rules: figures.market };
  }, [cfg, rulesOf]);
}

export const roomAt = (m: DocMarket, cfg: ProtectionConfig, leverage: number): LeverageRoom => roomFor(m, cfg, leverage);

/** The covered markets in words: "BTC, ETH and SOL", or "every market". */
export function coveredWords(m: DocMarket): string {
  return m.everyMarket || m.coins.length === 0 ? 'every market' : listCoins(m.coins);
}

/** A fraction as a percentage with no trailing zeros: 0.006 -> "0.6%". */
export const fracPct = (fraction: number, decimals = 2): string => `${Number((fraction * 100).toFixed(decimals))}%`;
