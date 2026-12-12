'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import type { LeaderRow, RescueView, TierId } from '@app/shared';
import { ModeNote } from '@/components/layout/ModeBadge';
import { PageBackdrop } from '@/components/layout/PageBackdrop';
import { rescueCard, type CardData } from '@/components/share/card';
import { PnlCardDialog } from '@/components/share/PnlCardDialog';
import { ArrowUpRight, ShareIcon } from '@/components/ui/icons';
import { Empty, Segmented, Skeleton, TierPill } from '@/components/ui/primitives';
import { explorerTx } from '@/lib/env';
import { cx, fmtUsd, fmtUsdCompact, shortAddr, toneOf } from '@/lib/format';
import { useLeaders } from '@/lib/keeper';
import { plural } from '@/lib/rules';
import { BOARD_MAX_DAYS, useTraderBoard, type TraderRow } from '@/lib/venue/leaders';
import { SOLANA_ADDRESS, useWallet } from '@/lib/wallet';

type Window = '7' | '30' | 'all';

const WINDOWS: { id: Window; label: string }[] = [
  { id: '7', label: '7 days' },
  { id: '30', label: '30 days' },
  { id: 'all', label: 'All time' },
];

/** One line of a board: a place, a wallet, and what put it there. */
interface Line {
  key: string | number;
  address: string;
  tier?: TierId | null;
  /** The figure the board is ranked by. */
  figure: ReactNode;
  /** A smaller word or two under it. */
  detail?: ReactNode;
  /** Something to press at the end of the line. */
  action?: ReactNode;
}

function Board({
  title,
  sub,
  lines,
  loading,
  failed,
  empty,
  mine,
}: {
  title: string;
  sub: string;
  lines: Line[] | null;
  loading: boolean;
  failed: boolean;
  empty: string;
  mine: string | undefined;
}) {
  return (
    <section aria-label={title} className="panel min-w-0 overflow-hidden">
      <div className="border-b border-deep-700 px-5 py-4">
        <h2 className="text-[15px] font-semibold text-chalk-100">{title}</h2>
        <p className="mt-0.5 text-xs text-chalk-500">{sub}</p>
      </div>
      {loading ? (
        <div className="space-y-3 p-5" aria-busy="true">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-6 w-full" />
          ))}
        </div>
      ) : failed || !lines ? (
        <Empty title="Unavailable right now">This board did not load. The page retries on its own.</Empty>
      ) : lines.length === 0 ? (
        <Empty title="Nobody yet">{empty}</Empty>
      ) : (
        <ol className="divide-y divide-deep-700/70">
          {lines.map((l, i) => {
            // A Solana address is compared as it is written: its capitals are part of it.
            const own = !!mine && l.address === mine;
            return (
              <li
                key={l.key}
                className={cx('flex items-center gap-3 px-5 py-2.5 text-[13px]', own ? 'bg-signal-900/60' : 'transition-colors hover:bg-white/[0.025]')}
              >
                <span className={cx('num w-5 shrink-0 text-right', i === 0 ? 'text-signal' : 'text-chalk-500')}>{i + 1}</span>
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                  {/* Orderly's ranking can name a wallet from another chain: there is no cover to look up for one. */}
                  {SOLANA_ADDRESS.test(l.address) ? (
                    <Link
                      href={`/rescue?address=${encodeURIComponent(l.address)}`}
                      className="num text-chalk-200 underline decoration-transparent underline-offset-4 hover:decoration-deep-500"
                      title="See this wallet’s cover"
                    >
                      {shortAddr(l.address, 4, 4)}
                    </Link>
                  ) : (
                    <span className="num text-chalk-200">{shortAddr(l.address, 6, 4)}</span>
                  )}
                  {own && <span className="rounded-xs bg-signal px-1.5 py-0.5 text-[10px] font-semibold text-signal-ink">You</span>}
                  {l.tier !== undefined && l.tier !== null && <TierPill tier={l.tier} />}
                </span>
                <span className="shrink-0 text-right">
                  <span className="num block text-chalk-100">{l.figure}</span>
                  {l.detail && <span className="block text-[11px] text-chalk-500">{l.detail}</span>}
                </span>
                {l.action}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

const walletLines = (rows: LeaderRow[], one: string, tone: string): Line[] =>
  rows.map((r) => ({
    key: r.address,
    address: r.address,
    tier: r.tier,
    figure: <span className={tone}>{fmtUsd(r.amountUsd)}</span>,
    detail: plural(r.count, one),
  }));

export function LeadersView() {
  const [win, setWin] = useState<Window>('7');
  const [card, setCard] = useState<CardData | null>(null);
  const days = win === 'all' ? null : Number(win);
  const { data, isLoading, isError } = useLeaders(days);
  const { address: mine } = useWallet();
  // Orderly's ranking reaches back 90 days at most, so "all time" there is the last 90.
  const tradeDays = days ?? BOARD_MAX_DAYS;
  const volume = useTraderBoard('volume', tradeDays);
  const profit = useTraderBoard('profit', tradeDays);
  const span = days === null ? 'since the start' : `in the last ${plural(days, 'day')}`;
  const tradeSpan = `in the last ${plural(tradeDays, 'day')}`;

  const rescueLines: Line[] | null = data
    ? data.biggestRescues.map((r: RescueView) => ({
        key: r.id,
        address: r.address,
        tier: r.tier,
        // Orange: this is the pool acting.
        figure: <span className="text-signal-400">+{fmtUsd(r.amountUsd)}</span>,
        detail: (
          <>
            {r.coin ?? 'Account'}
            {r.status === 'would-send' && ' · rehearsal'}
            {r.txHash && (
              <a
                href={explorerTx(r.txHash)}
                target="_blank"
                rel="noreferrer"
                className="ml-1.5 inline-flex items-center gap-0.5 hover:text-chalk-200"
                title="Open the transaction on a Solana explorer"
              >
                tx
                <ArrowUpRight size={10} />
              </a>
            )}
          </>
        ),
        // A rehearsal moved nothing, so there is nothing to show off.
        action:
          r.status === 'sent' ? (
            <button
              type="button"
              onClick={() => setCard(rescueCard(r))}
              aria-label="Share this rescue as a picture"
              title="Share as a picture"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-xs border border-deep-600 text-chalk-400 transition-colors hover:border-deep-500 hover:text-chalk-100"
            >
              <ShareIcon size={12} />
            </button>
          ) : undefined,
      }))
    : null;

  const traderLines = (rows: TraderRow[] | null, by: 'volume' | 'profit'): Line[] | null =>
    rows
      ? rows
          // A board of profits lists profits: a week in which everyone lost has no winners.
          .filter((r) => (by === 'profit' ? r.pnlUsd > 0 : r.volumeUsd > 0))
          .map((r) => ({
            key: r.address,
            address: r.address,
            figure:
              by === 'volume' ? fmtUsdCompact(r.volumeUsd) : <span className="text-up">{fmtUsd(r.pnlUsd, { sign: true, decimals: 0 })}</span>,
            detail:
              by === 'volume' ? (
                <span className={toneOf(r.pnlUsd, 0, 'text-chalk-500')}>{fmtUsd(r.pnlUsd, { sign: true, decimals: 0 })} closed</span>
              ) : (
                `${fmtUsdCompact(r.volumeUsd)} traded`
              ),
          }))
      : null;

  return (
    <div className="relative isolate">
      <PageBackdrop />
      <main className="mx-auto w-full max-w-6xl px-5 pt-12 pb-24">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div>
            <div className="eyebrow flex items-center gap-2.5 text-signal">
              <span aria-hidden="true" className="h-px w-6 bg-signal/60" />
              Leaderboard
            </div>
            <h1 className="display mt-3 max-w-3xl text-4xl text-chalk-100 sm:text-5xl">The biggest rescues. The busiest traders.</h1>
          </div>
          <Segmented<Window> className="w-full sm:w-80" value={win} onChange={setWin} options={WINDOWS} />
        </div>
        <p className="mt-5 max-w-2xl text-base leading-relaxed text-chalk-400">
          Who the pool has done most for, and who traded most on this terminal. Every wallet here is already public:
          the payments are on Solana and the trading figures are Orderly’s own.
        </p>
        <ModeNote className="mt-6 rounded-lg bg-warn/10 px-4 py-3 text-[13px] text-warn" />

        <div className="mt-8 grid gap-4 lg:grid-cols-2">
          <Board
            title="Biggest rescues"
            sub={`The largest single top-ups ${span}`}
            lines={rescueLines}
            loading={isLoading}
            failed={isError}
            empty="The first rescue takes first place."
            mine={mine}
          />
          <Board
            title="Most rescued"
            sub={`Wallets by everything sent to them in rescues ${span}`}
            lines={data ? walletLines(data.mostRescued, 'rescue', 'text-signal-400') : null}
            loading={isLoading}
            failed={isError}
            empty="No wallet has been rescued in this window."
            mine={mine}
          />
          <Board
            title="Most refunded"
            sub={`Wallets by refunds paid to them ${span}`}
            lines={data ? walletLines(data.mostRefunded, 'payment', 'text-up') : null}
            loading={isLoading}
            failed={isError}
            empty="No refund has been paid in this window."
            mine={mine}
          />
          <Board
            title="Top volume"
            sub={`Everything bought and sold ${tradeSpan}`}
            lines={traderLines(volume.rows, 'volume')}
            loading={!volume.rows && !volume.failed}
            failed={volume.failed}
            empty="Nobody has traded in this window yet."
            mine={mine}
          />
          <Board
            title="Top profit"
            sub={`Profit on trades closed ${tradeSpan}`}
            lines={traderLines(profit.rows, 'profit')}
            loading={!profit.rows && !profit.failed}
            failed={profit.failed}
            empty="Nobody has closed a trade in profit in this window yet."
            mine={mine}
          />
          <div className="flex flex-col justify-center rounded-xl border border-deep-700/70 p-6 text-sm leading-relaxed text-chalk-400">
            <h2 className="text-[15px] font-semibold text-chalk-100">How to read these</h2>
            <p className="mt-2">
              A rescue is margin the pool added when a covered position ran close to liquidation. A large one means a
              large position was in trouble, not that it was saved: rescues are best effort.
            </p>
            <p className="mt-2">
              Volume and profit come from Orderly’s ranking for this terminal, brought up to date about once an hour
              and reaching back {BOARD_MAX_DAYS} days at most. Past profit says nothing about the next trade.
            </p>
          </div>
        </div>
      </main>
      <PnlCardDialog data={card} onClose={() => setCard(null)} />
    </div>
  );
}
