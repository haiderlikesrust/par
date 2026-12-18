'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { BRAND, type LeaderRow, type RescueView, type TierId } from '@app/shared';
import { Avatar } from '@/components/explorer/parts';
import { ModeNote } from '@/components/layout/ModeBadge';
import { rescueCard, type CardData } from '@/components/share/card';
import { PnlCardDialog } from '@/components/share/PnlCardDialog';
import { ArrowUpRight, LeadersIcon, ShareIcon } from '@/components/ui/icons';
import { Empty, Segmented, Skeleton, TierPill } from '@/components/ui/primitives';
import { IconBadge, Page, PageHeader, Tile, type Tint } from '@/components/ui/tiles';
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

type BoardId = 'rescues' | 'rescued' | 'refunded' | 'volume' | 'profit';

const BOARDS: { id: BoardId; label: string }[] = [
  { id: 'rescues', label: 'Biggest rescues' },
  { id: 'rescued', label: 'Most rescued' },
  { id: 'refunded', label: 'Most refunded' },
  { id: 'volume', label: 'Top volume' },
  { id: 'profit', label: 'Top profit' },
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

/** First, second and third: a metal for each, on a soft wash of its own. */
const PODIUM: { tint: Tint; metal: string; chip: string; name: string }[] = [
  { tint: 'butter', metal: 'text-gold', chip: 'bg-gold/15 text-gold', name: 'First' },
  { tint: 'sand', metal: 'text-silver', chip: 'bg-silver/15 text-silver', name: 'Second' },
  { tint: 'peach', metal: 'text-bronze', chip: 'bg-bronze/15 text-bronze', name: 'Third' },
];

function YouChip() {
  return <span className="rounded-full bg-brand px-2 py-0.5 text-[10.5px] font-semibold text-brand-ink">You</span>;
}

/** A wallet as a link to its page. Orderly's ranking can name a wallet from another chain: there is no page to open for one. */
function Wallet({ address, className }: { address: string; className?: string }) {
  return SOLANA_ADDRESS.test(address) ? (
    <Link
      href={`/u/${encodeURIComponent(address)}`}
      className={cx('num truncate text-ink-100 underline decoration-transparent underline-offset-4 hover:decoration-paper-500', className)}
      title="See this wallet’s trades and cover"
    >
      {shortAddr(address, 4, 4)}
    </Link>
  ) : (
    <span className={cx('num truncate text-ink-100', className)}>{shortAddr(address, 6, 4)}</span>
  );
}

/** The top three, as three tiles: the first in the middle on a wide screen, and a little taller. */
function Podium({ lines, mine }: { lines: Line[]; mine: string | undefined }) {
  const top = lines.slice(0, 3);
  return (
    <ol className="grid gap-3 sm:grid-cols-3 sm:items-end sm:gap-4">
      {top.map((l, i) => {
        const look = PODIUM[i] ?? PODIUM[2];
        // A Solana address is compared as it is written: its capitals are part of it.
        const own = !!mine && l.address === mine;
        return (
          <Tile
            as="li"
            key={l.key}
            tint={look.tint}
            pad="md"
            aria-label={`${look.name} place`}
            className={cx(
              'flex flex-col',
              i === 0 ? 'sm:order-2 sm:min-h-[15.5rem]' : i === 1 ? 'sm:order-1 sm:min-h-[13.5rem]' : 'sm:order-3 sm:min-h-[12.5rem]',
              own && 'ring-2 ring-brand/50',
            )}
          >
            {/* On a phone the place, the wallet and the share button share one line. */}
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3 sm:flex-col sm:items-start sm:gap-5">
                <span className={cx('num flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[15px] font-semibold', look.chip)}>{i + 1}</span>
                <div className="flex min-w-0 items-center gap-2.5">
                  <Avatar address={l.address} size={i === 0 ? 40 : 34} />
                  <div className="min-w-0">
                    <div className="flex min-w-0 items-center gap-1.5 text-[14px]">
                      <Wallet address={l.address} className="font-medium" />
                      {own && <YouChip />}
                    </div>
                    {l.tier != null && <TierPill tier={l.tier} className="mt-1" />}
                  </div>
                </div>
              </div>
              {l.action}
            </div>
            <div className="mt-4 sm:mt-auto sm:pt-5">
              <div className={cx('num truncate leading-none font-semibold tracking-[-0.03em]', i === 0 ? 'text-[32px]' : 'text-[26px]')}>{l.figure}</div>
              {l.detail && <div className="mt-2 truncate text-[12.5px] text-ink-500">{l.detail}</div>}
            </div>
          </Tile>
        );
      })}
    </ol>
  );
}

/** Fourth place on: soft rows with a rank chip. */
function Rest({ lines, mine }: { lines: Line[]; mine: string | undefined }) {
  const rest = lines.slice(3);
  if (rest.length === 0) return null;
  return (
    <Tile pad="sm" className="mt-3 sm:mt-4">
      <ol start={4} className="space-y-0.5">
        {rest.map((l, i) => {
          const own = !!mine && l.address === mine;
          return (
            <li
              key={l.key}
              className={cx('flex min-w-0 items-center gap-3 rounded-[16px] px-3 py-2.5 text-[13.5px]', own ? 'bg-iris' : 'transition-colors hover:bg-paper-800')}
            >
              <span className="num flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-paper-750 text-[12px] font-semibold text-ink-300">
                {i + 4}
              </span>
              <Avatar address={l.address} size={28} />
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                <Wallet address={l.address} />
                {own && <YouChip />}
                {l.tier != null && <TierPill tier={l.tier} />}
              </span>
              <span className="shrink-0 text-right">
                <span className="num block font-medium text-ink-100">{l.figure}</span>
                {l.detail && <span className="block text-[12px] text-ink-500">{l.detail}</span>}
              </span>
              {l.action}
            </li>
          );
        })}
      </ol>
    </Tile>
  );
}

function Board({
  lines,
  loading,
  failed,
  empty,
  mine,
}: {
  lines: Line[] | null;
  loading: boolean;
  failed: boolean;
  empty: string;
  mine: string | undefined;
}) {
  if (loading) {
    return (
      <div aria-busy="true">
        <div className="grid gap-3 sm:grid-cols-3 sm:items-end sm:gap-4">
          <Skeleton className="h-[13.5rem] rounded-tile sm:order-1" />
          <Skeleton className="h-[15.5rem] rounded-tile sm:order-2" />
          <Skeleton className="h-[12.5rem] rounded-tile sm:order-3" />
        </div>
        <Skeleton className="mt-4 h-64 rounded-tile" />
      </div>
    );
  }
  if (failed || !lines) {
    return (
      <Tile>
        <Empty title="Unavailable right now">This board did not load. The page retries on its own.</Empty>
      </Tile>
    );
  }
  if (lines.length === 0) {
    return (
      <Tile>
        <Empty
          title="Nobody yet"
          icon={
            <IconBadge tint="butter">
              <LeadersIcon size={18} />
            </IconBadge>
          }
        >
          {empty}
        </Empty>
      </Tile>
    );
  }
  return (
    <>
      <Podium lines={lines} mine={mine} />
      <Rest lines={lines} mine={mine} />
    </>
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
  const [board, setBoard] = useState<BoardId>('rescues');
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
        // Iris: this is the pool acting.
        figure: <span className="text-brand-400">+{fmtUsd(r.amountUsd)}</span>,
        detail: (
          <>
            {r.coin ?? 'Account'}
            {r.status === 'would-send' && ' · rehearsal'}
            {r.txHash && (
              <a
                href={explorerTx(r.txHash)}
                target="_blank"
                rel="noreferrer"
                className="ml-1.5 inline-flex items-center gap-0.5 underline decoration-paper-500 underline-offset-2 hover:text-ink-200"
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
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-paper-850/80 text-ink-400 shadow-soft transition-colors hover:bg-paper-850 hover:text-ink-100"
            >
              <ShareIcon size={13} />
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
              by === 'volume' ? (
                <span className="text-ink-100">{fmtUsdCompact(r.volumeUsd)}</span>
              ) : (
                <span className="text-up">{fmtUsd(r.pnlUsd, { sign: true, decimals: 0 })}</span>
              ),
            detail:
              by === 'volume' ? (
                <span className={toneOf(r.pnlUsd, 0, 'text-ink-500')}>{fmtUsd(r.pnlUsd, { sign: true, decimals: 0 })} closed</span>
              ) : (
                `${fmtUsdCompact(r.volumeUsd)} traded`
              ),
          }))
      : null;

  const boards: Record<BoardId, { sub: string; lines: Line[] | null; loading: boolean; failed: boolean; empty: string }> = {
    rescues: {
      sub: `The largest single top-ups ${span}.`,
      lines: rescueLines,
      loading: isLoading,
      failed: isError,
      empty: 'The first rescue takes first place.',
    },
    rescued: {
      sub: `Wallets by everything sent to them in rescues ${span}.`,
      lines: data ? walletLines(data.mostRescued, 'rescue', 'text-brand-400') : null,
      loading: isLoading,
      failed: isError,
      empty: 'No wallet has been rescued in this window.',
    },
    refunded: {
      sub: `Wallets by refunds paid to them ${span}.`,
      lines: data ? walletLines(data.mostRefunded, 'payment', 'text-up') : null,
      loading: isLoading,
      failed: isError,
      empty: 'No refund has been paid in this window.',
    },
    volume: {
      sub: `Everything bought and sold ${tradeSpan}.`,
      lines: traderLines(volume.rows, 'volume'),
      loading: !volume.rows && !volume.failed,
      failed: volume.failed,
      empty: 'Nobody has traded in this window yet.',
    },
    profit: {
      sub: `Profit on trades closed ${tradeSpan}.`,
      lines: traderLines(profit.rows, 'profit'),
      loading: !profit.rows && !profit.failed,
      failed: profit.failed,
      empty: 'Nobody has closed a trade in profit in this window yet.',
    },
  };
  const shown = boards[board];

  return (
    <Page>
      <PageHeader
        title="Leaderboard"
        description="Who the pool helped most, and who traded most here."
        icon={
          <IconBadge tint="butter" size="lg">
            <LeadersIcon size={20} />
          </IconBadge>
        }
        actions={
          <div role="group" aria-label="Period">
            <Segmented<Window> className="w-[17rem]" value={win} onChange={setWin} options={WINDOWS} />
          </div>
        }
      />
      <ModeNote className="mb-4 rounded-[16px] bg-butter px-4 py-3 text-[13px] text-butter-ink" />

      {/* Which board: a row of chips that scrolls sideways on a phone. */}
      <div role="group" aria-label="Board" className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:px-0">
        {BOARDS.map((b) => {
          const on = b.id === board;
          return (
            <button
              key={b.id}
              type="button"
              aria-pressed={on}
              onClick={() => setBoard(b.id)}
              className={cx(
                'h-9 shrink-0 rounded-full px-4 text-[13px] font-medium whitespace-nowrap transition-colors',
                on ? 'bg-ink-100 text-paper-850' : 'border border-paper-700 bg-paper-850 text-ink-300 hover:text-ink-100',
              )}
            >
              {b.label}
            </button>
          );
        })}
      </div>
      <p className="mt-3 mb-4 text-[13px] text-ink-500">{shown.sub}</p>

      <section aria-label={BOARDS.find((b) => b.id === board)?.label}>
        <Board lines={shown.lines} loading={shown.loading} failed={shown.failed} empty={shown.empty} mine={mine} />
      </section>

      <Tile tint="sand" className="mt-3 sm:mt-4">
        <h2 className="text-[14.5px] font-semibold text-ink-100">How to read these</h2>
        <div className="mt-2 grid gap-x-8 gap-y-2 text-[13.5px] leading-relaxed text-ink-400 md:grid-cols-2">
          <p>
            A rescue is margin the pool added when a covered position ran close to liquidation. A large one means a large
            position was in trouble, not that it was saved: rescues are best effort.
          </p>
          <p>
            Volume and profit come from Orderly’s ranking for {BRAND.name}, brought up to date about once an hour and
            reaching back {BOARD_MAX_DAYS} days at most. Every wallet here is already public. Past profit says nothing
            about the next trade.
          </p>
        </div>
      </Tile>
      <PnlCardDialog data={card} onClose={() => setCard(null)} />
    </Page>
  );
}
