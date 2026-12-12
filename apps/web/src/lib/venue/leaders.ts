'use client';

import { useQuery } from '@tanstack/react-query';
import { BROKER_ID, ORDERLY_API } from '@/lib/env';
import { useMounted } from '@/lib/hooks';
import { num } from './shape';

/**
 * Who traded most, and who made most, on this terminal: Orderly's own public
 * ranking for one front end, read with a plain request. No account, no key.
 */

export interface TraderRow {
  address: string;
  /** Everything bought and sold in the window, in USD. */
  volumeUsd: number;
  /** Profit or loss on trades closed in the window, in USD. */
  pnlUsd: number;
}

export type TraderBoard = 'volume' | 'profit';

/** Orderly answers for at most this many days at once. */
export const BOARD_MAX_DAYS = 90;

const DAY = 86_400_000;

/** 2026-12-12: a UTC day as the ranking names it. */
export const boardDay = (ts: number): string => new Date(ts).toISOString().slice(0, 10);

/** The first and last UTC day of a window that ends today. */
export function boardRange(days: number, now: number): { from: string; to: string } {
  const span = Math.min(BOARD_MAX_DAYS, Math.max(1, Math.floor(days)));
  return { from: boardDay(now - (span - 1) * DAY), to: boardDay(now) };
}

interface BoardRow {
  address?: string;
  perp_volume?: number;
  realized_pnl?: number;
}

export function toTraderRows(rows: BoardRow[]): TraderRow[] {
  const out: TraderRow[] = [];
  for (const r of rows) {
    if (typeof r.address !== 'string' || !r.address) continue;
    out.push({ address: r.address, volumeUsd: num(r.perp_volume), pnlUsd: num(r.realized_pnl) });
  }
  return out;
}

const SORT: Record<TraderBoard, string> = { volume: 'descending_perp_volume', profit: 'descending_realized_pnl' };

/**
 * The top ten of one board over the last `days` days. Null until the first
 * answer; `failed` when Orderly gave none. The day the window ends on is
 * fixed when the page loads: a ranking does not need to roll over at midnight.
 */
export function useTraderBoard(board: TraderBoard, days: number): { rows: TraderRow[] | null; failed: boolean } {
  const mounted = useMounted();
  const { data, isError } = useQuery({
    queryKey: ['orderly', 'public', 'board', board, days],
    queryFn: async () => {
      const { from, to } = boardRange(days, Date.now());
      const query = `start_date=${from}&end_date=${to}&broker_id=${encodeURIComponent(BROKER_ID)}&page=1&size=10&sort=${SORT[board]}&aggregateBy=address`;
      const res = await fetch(`${ORDERLY_API}/v1/broker/leaderboard/daily?${query}`, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`Orderly ${res.status} on the ranking`);
      const body = (await res.json()) as { success?: boolean; data?: { rows?: BoardRow[] } };
      if (body.success === false || !Array.isArray(body.data?.rows)) throw new Error('Orderly gave no ranking');
      return toTraderRows(body.data.rows);
    },
    enabled: !!BROKER_ID,
    // Orderly brings the ranking up to date about once an hour.
    staleTime: 5 * 60_000,
    refetchInterval: 10 * 60_000,
  });
  if (!mounted) return { rows: null, failed: false };
  // With no id of our own there is no board to ask for.
  if (!BROKER_ID) return { rows: null, failed: true };
  return { rows: data ?? null, failed: isError && !data };
}
