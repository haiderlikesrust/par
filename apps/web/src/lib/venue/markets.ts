'use client';

import { MarketsType, useMarkets, useSymbolsInfo } from '@orderly.network/hooks';
import type { API } from '@orderly.network/types';
import { useCallback, useMemo } from 'react';
import { coinOf } from '@app/shared';
import { BROKER_ID } from '@/lib/env';
import { isOpenMarket, num, toRules, type Market, type MarketRules } from './shape';

/**
 * Market data for the terminal, from Orderly's SDK. Pages that only need a
 * price or a margin rate read `./public` instead and never load the SDK.
 */

export { symbolOf, type Market, type MarketRules } from './shape';

/**
 * Looks up any market's rules. The answer is undefined until Orderly's market
 * list has loaded, and for a market it does not list.
 */
export function useRulesOf(): (symbol: string) => MarketRules | undefined {
  const info = useSymbolsInfo();
  return useCallback(
    (symbol: string) => {
      if (info.isNil) return undefined;
      const read = info[symbol] as (() => API.SymbolExt) | undefined;
      if (typeof read !== 'function') return undefined;
      try {
        return toRules(symbol, read());
      } catch {
        return undefined;
      }
    },
    [info],
  );
}

/** One market's rules, or null while loading or when the market does not exist. */
export function useMarketRules(symbol: string): { rules: MarketRules | null; loading: boolean } {
  const info = useSymbolsInfo();
  let raw: API.SymbolExt | undefined;
  if (!info.isNil) {
    const read = info[symbol] as (() => API.SymbolExt) | undefined;
    try {
      raw = typeof read === 'function' ? read() : undefined;
    } catch {
      raw = undefined;
    }
  }
  // Orderly hands back the same object until its list changes, so this holds still between renders.
  const rules = useMemo(() => toRules(symbol, raw) ?? null, [symbol, raw]);
  return { rules, loading: info.isNil };
}

/**
 * Every market open to this front end, most traded first. Orderly's list also
 * carries markets that other front ends created for their own users; those
 * cannot be traded from here, so they are left out.
 */
export function useMarketList(): { markets: Market[]; loading: boolean } {
  const [rows] = useMarkets(MarketsType.ALL);
  const markets = useMemo(() => {
    const out: Market[] = [];
    for (const r of rows ?? []) {
      if (r.broker_id && r.broker_id !== BROKER_ID) continue;
      if (!isOpenMarket(r.symbol)) continue;
      const open = num(r['24h_open']);
      const close = num(r['24h_close']);
      out.push({
        symbol: r.symbol,
        coin: coinOf(r.symbol),
        markPx: num(r.mark_price) || close,
        indexPx: num(r.index_price),
        change: Number.isFinite(r.change) ? r.change : open > 0 ? (close - open) / open : 0,
        volumeUsd: num(r['24h_amount']),
        openInterestUsd: num(r.openInterest) || num(r.open_interest) * (num(r.mark_price) || close),
        funding: num(r.est_funding_rate),
        nextFundingTime: num(r.next_funding_time),
        maxLeverage: num(r.leverage) || 0,
        pxDecimals: r.quote_dp ?? 2,
      });
    }
    out.sort((a, b) => b.volumeUsd - a.volumeUsd);
    return out;
  }, [rows]);
  return { markets, loading: !rows || rows.length === 0 };
}
