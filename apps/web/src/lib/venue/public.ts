'use client';

import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { coinOf } from '@app/shared';
import { BROKER_ID, ORDERLY_API } from '@/lib/env';
import { useMounted } from '@/lib/hooks';
import { isOpenMarket, num, symbolOf, toRules, type Market, type MarketRules, type RulesRow } from './shape';

/**
 * Orderly's public market data, read with plain requests.
 *
 * The terminal gets the same figures from Orderly's SDK, over a socket. The
 * SDK is two megabytes of script, so the pages that only need a price or a
 * margin rate (the front page, the docs, Rescue) read them from here and
 * never load it. No account, no key: these two lists are open to anyone.
 */

interface FuturesRow {
  symbol: string;
  broker_id?: string | null;
  status?: string;
  mark_price?: number;
  index_price?: number;
  '24h_open'?: number;
  '24h_close'?: number;
  '24h_amount'?: number;
  open_interest?: number;
  est_funding_rate?: number;
  next_funding_time?: number;
}

type InfoRow = RulesRow & { symbol: string; broker_id?: string | null };

async function rows<T>(path: string): Promise<T[]> {
  const res = await fetch(`${ORDERLY_API}${path}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`Orderly ${res.status} on ${path}`);
  const body = (await res.json()) as { success?: boolean; data?: { rows?: T[] } };
  const list = body.data?.rows;
  if (body.success === false || !Array.isArray(list)) throw new Error(`Orderly gave no rows on ${path}`);
  return list;
}

/** Ours to list: open to every front end, or created for this one. */
const listed = (r: { symbol: string; broker_id?: string | null }): boolean =>
  r.broker_id ? r.broker_id === BROKER_ID : isOpenMarket(r.symbol);

function useRulesRows() {
  return useQuery({
    queryKey: ['orderly', 'public', 'info'],
    queryFn: () => rows<InfoRow>('/v1/public/info'),
    // Margin rates and tick sizes change a few times a year.
    staleTime: 5 * 60_000,
    refetchInterval: 10 * 60_000,
  });
}

/**
 * Every market's rules, looked up by coin (`BTC`) or by Orderly's own name
 * (`PERP_BTC_USDC`). Undefined until the list has loaded, and for a market
 * that is not listed here.
 */
export function usePublicRules(): {
  rulesOf: (coinOrSymbol: string) => MarketRules | undefined;
  all: MarketRules[];
  loading: boolean;
  failed: boolean;
} {
  const mounted = useMounted();
  const { data, isPending, isError } = useRulesRows();
  const all = useMemo(() => {
    const out: MarketRules[] = [];
    for (const r of data ?? []) {
      if (!listed(r)) continue;
      const rules = toRules(r.symbol, r);
      if (rules) out.push(rules);
    }
    return out;
  }, [data]);
  const bySymbol = useMemo(() => new Map(all.map((r) => [r.symbol, r])), [all]);
  const rulesOf = useCallback(
    (coinOrSymbol: string) => bySymbol.get(coinOrSymbol) ?? bySymbol.get(symbolOf(coinOrSymbol)),
    [bySymbol],
  );
  // Until the page has hydrated nothing is known, whatever an earlier page left in the cache:
  // otherwise the first client render could differ from the HTML the server sent.
  if (!mounted) return { rulesOf: NOTHING, all: NONE, loading: true, failed: false };
  return { rulesOf, all, loading: isPending, failed: isError && !data };
}

const NONE: MarketRules[] = [];
const NOTHING = (): undefined => undefined;

/**
 * Every market open to this front end with its live price, most traded
 * first. Null until the first answer; `failed` when Orderly did not give one.
 */
export function usePublicMarkets(everyMs = 10_000): { markets: Market[] | null; failed: boolean } {
  const mounted = useMounted();
  const info = useRulesRows();
  const { data, isError } = useQuery({
    queryKey: ['orderly', 'public', 'futures'],
    queryFn: () => rows<FuturesRow>('/v1/public/futures'),
    refetchInterval: everyMs,
  });

  const markets = useMemo(() => {
    if (!data) return null;
    const rulesBySymbol = new Map<string, MarketRules>();
    for (const r of info.data ?? []) {
      const rules = toRules(r.symbol, r);
      if (rules) rulesBySymbol.set(r.symbol, rules);
    }
    const out: Market[] = [];
    for (const r of data) {
      if (!listed(r) || (r.status && r.status !== 'ACTIVE')) continue;
      const rules = rulesBySymbol.get(r.symbol);
      const open = num(r['24h_open']);
      const close = num(r['24h_close']);
      const markPx = num(r.mark_price) || close;
      if (!(markPx > 0)) continue;
      out.push({
        symbol: r.symbol,
        coin: coinOf(r.symbol),
        markPx,
        indexPx: num(r.index_price),
        change: open > 0 ? (close - open) / open : 0,
        volumeUsd: num(r['24h_amount']),
        openInterestUsd: num(r.open_interest) * markPx,
        funding: num(r.est_funding_rate),
        nextFundingTime: num(r.next_funding_time),
        maxLeverage: rules?.maxLeverage ?? 0,
        pxDecimals: rules?.pxDecimals ?? 2,
      });
    }
    out.sort((a, b) => b.volumeUsd - a.volumeUsd);
    return out;
  }, [data, info.data]);

  if (!mounted) return { markets: null, failed: false };
  return { markets, failed: isError && !data };
}
