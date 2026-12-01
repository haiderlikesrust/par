'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { PositionView } from '@parry/shared';
import { ModeNote } from '@/components/layout/ModeBadge';
import { PageBackdrop } from '@/components/layout/PageBackdrop';
import { PositionsIcon } from '@/components/ui/icons';
import { Empty, Pill, Skeleton, Stat, TierPill } from '@/components/ui/primitives';
import { cx, fmtPct, fmtPx, fmtSize, fmtUsd, fmtUsdCompact, shortAddr, timeAgo } from '@/lib/format';
import { useMids } from '@/lib/hl/markets';
import { usePositions } from '@/lib/keeper';
import { useWallet } from '@/lib/wallet';

type Side = 'all' | 'long' | 'short';

const SIDES: { id: Side; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'long', label: 'Longs' },
  { id: 'short', label: 'Shorts' },
];

/** A position with the live price laid over what the keeper last read. */
interface Live {
  /** The current mid price on Hyperliquid, or null until the stream delivers one. */
  price: number | null;
  valueUsd: number;
  pnlUsd: number | null;
  /** How far the price is from the liquidation price, as a percentage of the price. */
  toLiqPct: number | null;
}

function live(p: PositionView, mids: Record<string, number>): Live {
  const mid = mids[p.coin];
  const price = typeof mid === 'number' && mid > 0 ? mid : null;
  const direction = p.side === 'long' ? 1 : -1;
  return {
    price,
    valueUsd: price !== null ? p.size * price : p.valueUsd,
    pnlUsd: price !== null && p.entryPx !== null ? (price - p.entryPx) * p.size * direction : null,
    toLiqPct: price !== null && p.liqPx !== null && p.liqPx > 0 ? (Math.abs(price - p.liqPx) / price) * 100 : null,
  };
}

function Cover({ p }: { p: PositionView }) {
  if (p.shielded) {
    return (
      <Pill tone="lime" dot>
        Shielded
      </Pill>
    );
  }
  if (p.margin === 'isolated') return <Pill tone="warn">Isolated</Pill>;
  return <Pill>Not covered</Pill>;
}

function Table({ items, mids, mine }: { items: PositionView[]; mids: Record<string, number>; mine: string | undefined }) {
  const th = 'px-3 py-3 font-normal whitespace-nowrap';
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[1040px] text-left text-[13px]">
        <thead>
          <tr className="eyebrow text-[10px]">
            <th className={cx(th, 'pl-5')}>Wallet</th>
            <th className={th}>Market</th>
            <th className={cx(th, 'text-right')}>Size</th>
            <th className={cx(th, 'text-right')}>Value</th>
            <th className={cx(th, 'text-right')}>Entry</th>
            <th className={cx(th, 'text-right')}>Price</th>
            <th
              className={cx(th, 'cursor-help text-right')}
              title="Hyperliquid’s own figure. On cross margin the whole account balance backs the position, so it can be far from the entry price even at high leverage."
            >
              Liq. price
            </th>
            <th className={cx(th, 'text-right')}>To liq.</th>
            <th className={cx(th, 'text-right')}>PnL</th>
            <th className={th}>Cover</th>
            <th className={cx(th, 'pr-5 text-right')}>Checked</th>
          </tr>
        </thead>
        <tbody>
          {items.map((p) => {
            const l = live(p, mids);
            const long = p.side === 'long';
            const own = !!mine && p.address.toLowerCase() === mine;
            return (
              <tr
                key={`${p.address}:${p.coin}`}
                className={cx('border-t border-ink-700/70 transition-colors', own ? 'bg-lime-900/60' : 'hover:bg-white/[0.025]')}
              >
                <td className="py-3 pr-3 pl-5">
                  <span className="num text-fog-200">{shortAddr(p.address)}</span>
                  {own && <span className="ml-2 rounded-xs bg-lime px-1.5 py-0.5 text-[10px] font-semibold text-lime-ink">You</span>}
                  <TierPill tier={p.tier} className="ml-2 align-middle" />
                </td>
                <td className="px-3 py-3">
                  <Link
                    href={`/trade/${encodeURIComponent(p.coin)}?address=${p.address}`}
                    className="font-medium text-fog-100 hover:text-lime"
                    title="Open this account in the terminal, read-only"
                  >
                    {p.coin}
                  </Link>
                  <span className={cx('ml-2 text-[11px]', long ? 'text-up' : 'text-down')}>
                    {long ? 'Long' : 'Short'}
                    {p.leverage !== null && ` ${p.leverage}×`}
                  </span>
                </td>
                <td className={cx('num px-3 py-3 text-right', long ? 'text-up' : 'text-down')}>{fmtSize(p.size, 5)}</td>
                <td className="num px-3 py-3 text-right text-fog-100">{fmtUsd(l.valueUsd)}</td>
                <td className="num px-3 py-3 text-right text-fog-200">{p.entryPx !== null ? fmtPx(p.entryPx) : '—'}</td>
                <td className="num px-3 py-3 text-right text-fog-200">{l.price !== null ? fmtPx(l.price) : '—'}</td>
                <td className="num px-3 py-3 text-right text-fog-300">{p.liqPx !== null ? fmtPx(p.liqPx) : '—'}</td>
                <td
                  className={cx(
                    'num px-3 py-3 text-right',
                    l.toLiqPct === null ? 'text-fog-500' : l.toLiqPct < 2 ? 'text-down' : l.toLiqPct < 5 ? 'text-warn' : 'text-fog-300',
                  )}
                >
                  {l.toLiqPct !== null ? fmtPct(l.toLiqPct, l.toLiqPct < 10 ? 2 : 1) : '—'}
                </td>
                <td className={cx('num px-3 py-3 text-right', l.pnlUsd === null ? 'text-fog-500' : l.pnlUsd >= 0 ? 'text-up' : 'text-down')}>
                  {l.pnlUsd !== null ? fmtUsd(l.pnlUsd, { sign: true }) : '—'}
                </td>
                <td className="px-3 py-3">
                  <Cover p={p} />
                </td>
                <td className="num py-3 pr-5 pl-3 text-right text-fog-500">{timeAgo(p.checkedAt)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function TradesView() {
  const { data, isLoading, isError } = usePositions(200);
  const { address } = useWallet();
  const mids = useMids();
  const [side, setSide] = useState<Side>('all');
  const mine = address?.toLowerCase();

  const all = data?.items ?? [];
  const shown = side === 'all' ? all : all.filter((p) => p.side === side);
  const s = data?.summary;
  const total = s ? s.longUsd + s.shortUsd : 0;
  const shielded = all.filter((p) => p.shielded).length;

  return (
    <div className="relative isolate">
      <PageBackdrop />
      <main className="mx-auto w-full max-w-6xl px-5 pt-12 pb-24">
        <div className="eyebrow flex items-center gap-2.5 text-lime">
          <span aria-hidden="true" className="h-px w-6 bg-lime/60" />
          Live positions
        </div>
        <h1 className="display mt-3 max-w-3xl text-5xl text-fog-100 sm:text-6xl">What holders have open right now.</h1>
        <p className="mt-5 max-w-2xl text-base leading-relaxed text-fog-400">
          Every open position in a wallet that holds a $PARRY tier, whether it was opened on this terminal or on
          Hyperliquid itself. Positions are public on Hyperliquid; this page gathers the ones the Shield is watching.
        </p>
        <ModeNote className="mt-6 rounded-md border border-warn/30 bg-warn-900 px-4 py-3 text-[13px] text-warn" />

        <section aria-label="Summary" className="panel mt-8 grid grid-cols-2 gap-x-6 gap-y-7 p-6 lg:grid-cols-4">
          <Stat
            label="Open positions"
            loading={isLoading}
            value={s ? s.positions.toLocaleString('en-US') : '—'}
            sub={s ? `in ${s.wallets.toLocaleString('en-US')} ${s.wallets === 1 ? 'wallet' : 'wallets'}` : undefined}
            valueClassName="text-2xl"
          />
          <Stat
            label="Long"
            loading={isLoading}
            value={s ? fmtUsdCompact(s.longUsd) : '—'}
            sub={s && total > 0 ? `${Math.round((s.longUsd / total) * 100)}% of open value` : 'open value'}
            valueClassName="text-2xl text-up"
          />
          <Stat
            label="Short"
            loading={isLoading}
            value={s ? fmtUsdCompact(s.shortUsd) : '—'}
            sub={s && total > 0 ? `${Math.round((s.shortUsd / total) * 100)}% of open value` : 'open value'}
            valueClassName="text-2xl text-down"
          />
          <Stat
            label="Shielded"
            loading={isLoading}
            value={data ? shielded.toLocaleString('en-US') : '—'}
            sub="cross margin, in a covered market"
            valueClassName="text-2xl text-lime"
          />
        </section>

        <section aria-label="Open positions" className="panel mt-4 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-ink-700 px-5 py-3">
            <h2 className="text-[15px] font-semibold text-fog-100">Open positions</h2>
            <div role="group" aria-label="Show" className="flex rounded-md border border-ink-600 p-0.5">
              {SIDES.map((t) => (
                <button
                  key={t.id}
                  onClick={() => setSide(t.id)}
                  aria-pressed={side === t.id}
                  className={cx(
                    'h-7 rounded-sm px-3 text-xs font-medium transition-colors',
                    side === t.id ? 'bg-ink-700 text-fog-100' : 'text-fog-400 hover:text-fog-100',
                  )}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>
          {isLoading ? (
            <div className="space-y-3 p-5" aria-busy="true">
              {Array.from({ length: 6 }, (_, i) => (
                <Skeleton key={i} className="h-6 w-full" />
              ))}
            </div>
          ) : isError ? (
            <Empty title="Positions are unavailable right now">The Shield service did not answer. This page retries on its own.</Empty>
          ) : all.length === 0 ? (
            <Empty title="Nobody has a position open" icon={<PositionsIcon size={20} />}>
              When a holder opens one on Hyperliquid it shows here within a few minutes.
            </Empty>
          ) : shown.length === 0 ? (
            <Empty title={side === 'long' ? 'No longs are open' : 'No shorts are open'} />
          ) : (
            <Table items={shown} mids={mids} mine={mine} />
          )}
          {s && s.positions > all.length && (
            <p className="border-t border-ink-700 px-5 py-3 text-xs text-fog-500">
              Showing the {all.length} largest of {s.positions.toLocaleString('en-US')} open positions.
            </p>
          )}
        </section>

        <section className="mt-12 grid gap-x-10 gap-y-8 sm:grid-cols-3">
          {[
            [
              'Where this comes from',
              'Hyperliquid shows every account’s positions to anyone. The keeper reads the wallets that hold a tier, and this page lists what it found. The same figures are on Hyperliquid’s own explorer.',
            ],
            [
              'How fresh it is',
              'Price, value and profit follow the market live. Size, entry and liquidation price are from the keeper’s last look at the wallet: about every two minutes, and every few seconds as it nears liquidation.',
            ],
            [
              'What Shielded means',
              'The position is on cross margin in a covered market, so a rescue can reach it. Rescues are best-effort. Nobody but the owner can add margin to an isolated position.',
            ],
          ].map(([t, b]) => (
            <div key={t} className="border-t border-ink-600 pt-5">
              <h3 className="text-[15px] font-semibold text-fog-100">{t}</h3>
              <p className="mt-2 text-sm leading-relaxed text-fog-400">{b}</p>
            </div>
          ))}
        </section>
      </main>
    </div>
  );
}
