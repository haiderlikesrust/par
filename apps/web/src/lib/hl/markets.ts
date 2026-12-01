'use client';

import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { info, n, subs, useHlSubscription } from './client';

export interface Market {
  coin: string;
  /** Asset index used in orders. */
  index: number;
  szDecimals: number;
  maxLeverage: number;
  onlyIsolated: boolean;
  markPx: number;
  midPx: number;
  oraclePx: number;
  prevDayPx: number;
  change24hPct: number;
  volume24hUsd: number;
  /** Hourly funding rate as a fraction. */
  funding: number;
  openInterestUsd: number;
}

interface Ctx {
  markPx: string;
  midPx?: string | null;
  oraclePx: string;
  prevDayPx: string;
  dayNtlVlm: string;
  funding: string;
  openInterest: string;
}

function toMarket(
  u: { name: string; szDecimals: number; maxLeverage: number; onlyIsolated?: boolean },
  index: number,
  c: Ctx,
): Market {
  const mark = n(c.markPx);
  const prev = n(c.prevDayPx);
  return {
    coin: u.name,
    index,
    szDecimals: u.szDecimals,
    maxLeverage: u.maxLeverage,
    onlyIsolated: !!u.onlyIsolated,
    markPx: mark,
    midPx: n(c.midPx) || mark,
    oraclePx: n(c.oraclePx),
    prevDayPx: prev,
    change24hPct: prev > 0 ? ((mark - prev) / prev) * 100 : 0,
    volume24hUsd: n(c.dayNtlVlm),
    funding: n(c.funding),
    openInterestUsd: n(c.openInterest) * mark,
  };
}

/** Every listed perp with its latest context. Delisted markets are dropped; indices are kept. */
export function useMarkets() {
  return useQuery({
    queryKey: ['hl', 'markets'],
    queryFn: async (): Promise<Market[]> => {
      const [meta, ctxs] = await info().metaAndAssetCtxs();
      const out: Market[] = [];
      meta.universe.forEach((u, i) => {
        const c = ctxs[i];
        if (!c || (u as { isDelisted?: boolean }).isDelisted) return;
        out.push(toMarket(u, i, c as unknown as Ctx));
      });
      return out;
    },
    refetchInterval: 15_000,
    staleTime: 10_000,
  });
}

export function findMarket(markets: Market[] | undefined, coin: string): Market | undefined {
  const k = coin.toLowerCase();
  return markets?.find((m) => m.coin.toLowerCase() === k);
}

export interface LiveCtx {
  markPx: number;
  midPx: number;
  oraclePx: number;
  prevDayPx: number;
  volume24hUsd: number;
  funding: number;
  openInterestUsd: number;
}

/** Streaming context for the market on screen. */
export function useLiveCtx(coin: string | undefined): LiveCtx | null {
  const [state, setState] = useState<{ coin: string; ctx: LiveCtx } | null>(null);
  useHlSubscription(() => {
    if (!coin) return null;
    return subs().activeAssetCtx({ coin }, (e) => {
      const c = e.ctx as unknown as Ctx;
      const mark = n(c.markPx);
      setState({
        coin,
        ctx: {
          markPx: mark,
          midPx: n(c.midPx) || mark,
          oraclePx: n(c.oraclePx),
          prevDayPx: n(c.prevDayPx),
          volume24hUsd: n(c.dayNtlVlm),
          funding: n(c.funding),
          openInterestUsd: n(c.openInterest) * mark,
        },
      });
    });
  }, [coin]);
  return state && state.coin === coin ? state.ctx : null;
}

/** All mids, refreshed at most twice a second so tables do not thrash. */
export function useMids(enabled = true): Record<string, number> {
  const [mids, setMids] = useState<Record<string, number>>({});
  const last = useRef(0);
  useHlSubscription(() => {
    if (!enabled) return null;
    return subs().allMids((e) => {
      const now = Date.now();
      if (now - last.current < 500) return;
      last.current = now;
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(e.mids)) out[k] = n(v as string);
      setMids(out);
    });
  }, [enabled]);
  return mids;
}

export interface BookLevel {
  px: number;
  sz: number;
  /** Running total from the top of the book. */
  total: number;
}

export interface Book {
  bids: BookLevel[];
  asks: BookLevel[];
  time: number;
}

export function useOrderBook(coin: string | undefined, depth = 12): Book | null {
  const [state, setState] = useState<{ coin: string; book: Book } | null>(null);
  useHlSubscription(() => {
    if (!coin) return null;
    return subs().l2Book({ coin }, (e) => {
      const side = (levels: { px: string; sz: string }[]): BookLevel[] => {
        let total = 0;
        return levels.slice(0, depth).map((l) => {
          const sz = n(l.sz);
          total += sz;
          return { px: n(l.px), sz, total };
        });
      };
      setState({
        coin,
        book: { bids: side(e.levels[0]), asks: side(e.levels[1]), time: e.time },
      });
    });
  }, [coin, depth]);
  return state && state.coin === coin ? state.book : null;
}

export interface Trade {
  tid: number;
  px: number;
  sz: number;
  isBuy: boolean;
  time: number;
}

export function useTrades(coin: string | undefined, keep = 40): Trade[] {
  const [state, setState] = useState<{ coin: string; trades: Trade[] }>({ coin: '', trades: [] });
  useHlSubscription(() => {
    if (!coin) return null;
    return subs().trades({ coin }, (events) => {
      const incoming: Trade[] = events
        .map((t) => ({ tid: t.tid, px: n(t.px), sz: n(t.sz), isBuy: t.side === 'B', time: t.time }))
        .sort((a, b) => b.time - a.time || b.tid - a.tid);
      setState((prev) => {
        const base = prev.coin === coin ? prev.trades : [];
        const seen = new Set(incoming.map((t) => t.tid));
        return { coin, trades: [...incoming, ...base.filter((t) => !seen.has(t.tid))].slice(0, keep) };
      });
    });
  }, [coin, keep]);
  return state.coin === coin ? state.trades : [];
}
