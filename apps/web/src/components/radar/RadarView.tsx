'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { BRAND, type PositionView } from '@app/shared';
import { ModeNote } from '@/components/layout/ModeBadge';
import { PageBackdrop } from '@/components/layout/PageBackdrop';
import { RadarIcon } from '@/components/ui/icons';
import { Empty, Pill, Skeleton, Stat, TierPill } from '@/components/ui/primitives';
import { REACH_LABEL, REACH_TONE } from '@/lib/cover';
import { cx, fmtPct, fmtPx, fmtSize, fmtUsd, fmtUsdCompact, shortAddr, timeAgo, toneOf } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { usePositions } from '@/lib/keeper';
import { pct, useRules } from '@/lib/rules';
import { useWallet } from '@/lib/wallet';
import { LiveScope, positionKey } from './LiveScope';

type Side = 'all' | 'long' | 'short';
type Order = 'closest' | 'largest';

const SIDES: { id: Side; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'long', label: 'Longs' },
  { id: 'short', label: 'Shorts' },
];

const ORDERS: { id: Order; label: string }[] = [
  { id: 'closest', label: 'Closest first' },
  { id: 'largest', label: 'Largest first' },
];

/** Positions this close to liquidation, in percent, are shown in amber. Inside the Mayday line they are red. */
const NEAR_PCT = 5;

/** Closest to liquidation first; a position with no liquidation price goes last. */
const byDistance = (a: PositionView, b: PositionView): number =>
  (a.distancePct ?? Number.POSITIVE_INFINITY) - (b.distancePct ?? Number.POSITIVE_INFINITY) || b.valueUsd - a.valueUsd;

const dist = (d: number | null): string => (d == null ? '—' : fmtPct(d, d < 10 ? 2 : 1));

function distanceTone(d: number | null, line: number): string {
  if (d == null) return 'text-chalk-500';
  if (d <= line) return 'text-down';
  if (d <= NEAR_PCT) return 'text-warn';
  return 'text-chalk-200';
}

/** Profit or loss at the keeper's last look, from its own entry and mark prices. */
function pnlOf(p: PositionView): number | null {
  if (p.markPx == null || p.entryPx == null) return null;
  return (p.markPx - p.entryPx) * p.size * (p.side === 'long' ? 1 : -1);
}

function SideTag({ p }: { p: PositionView }) {
  const long = p.side === 'long';
  return (
    <span className={long ? 'text-up' : 'text-down'}>
      {long ? 'Long' : 'Short'}
      {p.leverage != null && ` ${p.leverage}×`}
    </span>
  );
}

function Toggle<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex rounded-sm border border-deep-600 p-0.5">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          onClick={() => onChange(o.id)}
          aria-pressed={value === o.id}
          className={cx(
            'h-7 rounded-xs px-3 text-xs font-medium whitespace-nowrap transition-colors',
            value === o.id ? 'bg-deep-700 text-chalk-100' : 'text-chalk-400 hover:text-chalk-100',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** The few positions nearest the centre of the dial, as a list. */
function Closest({
  items,
  line,
  active,
  onActive,
}: {
  items: PositionView[];
  line: number;
  active: string | null;
  onActive: (key: string | null) => void;
}) {
  return (
    <ol className="divide-y divide-deep-700/70">
      {items.map((p) => {
        const key = positionKey(p);
        return (
          <li
            key={key}
            onMouseEnter={() => onActive(key)}
            onMouseLeave={() => onActive(null)}
            className={cx('flex items-center gap-4 px-5 py-3 transition-colors', active === key && 'bg-white/[0.035]')}
          >
            <span className={cx('num w-[4.25rem] shrink-0 text-right text-lg', distanceTone(p.distancePct, line))}>
              {dist(p.distancePct)}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px]">
                <span className="font-medium text-chalk-100">{p.coin}</span> <SideTag p={p} />
              </span>
              <span className="num block truncate text-[11px] text-chalk-500">
                {shortAddr(p.address, 4, 4)} · {fmtUsdCompact(p.valueUsd)}
                {/* On a phone there is no room for the label beside the row, so it goes here. */}
                <span className="font-sans sm:hidden"> · {REACH_LABEL[p.reach]}</span>
              </span>
            </span>
            <span className="hidden shrink-0 sm:inline-flex">
              <Pill tone={REACH_TONE[p.reach]} dot>
                {REACH_LABEL[p.reach]}
              </Pill>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function Table({
  items,
  mine,
  line,
  active,
  onActive,
}: {
  items: PositionView[];
  mine: string | undefined;
  line: number;
  active: string | null;
  onActive: (key: string | null) => void;
}) {
  const th = 'px-3 py-3 font-normal whitespace-nowrap';
  // Entry and size are the first to go on a narrow laptop, so the table still fits without scrolling there.
  const wide = 'hidden xl:table-cell';
  return (
    <>
      {/* A phone has no room for ten columns: there each position is two lines, the distance first. */}
      <ol className="divide-y divide-deep-700/70 border-t border-deep-700/70 sm:hidden">
        {items.map((p) => {
          const own = !!mine && p.address === mine;
          const pnl = pnlOf(p);
          return (
            <li key={positionKey(p)} className={cx('flex items-center gap-3.5 px-5 py-3', own && 'bg-signal-900/50')}>
              <span className={cx('num w-[3.75rem] shrink-0 text-right text-base', distanceTone(p.distancePct, line))}>
                {dist(p.distancePct)}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-2 text-[13px]">
                  <span className="truncate">
                    <Link href={`/trade/${encodeURIComponent(p.coin)}`} className="font-medium text-chalk-100">
                      {p.coin}
                    </Link>{' '}
                    <SideTag p={p} />
                    {p.margin === 'isolated' && <span className="text-chalk-500"> · isolated</span>}
                  </span>
                  <span className="num shrink-0 text-chalk-100">{fmtUsd(p.valueUsd, { decimals: 0 })}</span>
                </span>
                <span className="mt-0.5 flex items-baseline justify-between gap-2 text-[11px] text-chalk-500">
                  <span className="truncate">
                    <Link href={`/rescue?address=${encodeURIComponent(p.address)}`} className="num text-chalk-400">
                      {shortAddr(p.address, 4, 4)}
                    </Link>
                    {own && <span className="ml-1.5 rounded-xs bg-signal px-1 py-px text-[10px] font-semibold text-signal-ink">You</span>}
                    {' · '}
                    {REACH_LABEL[p.reach]}
                  </span>
                  <span className={cx('num shrink-0', pnl == null ? 'text-chalk-500' : toneOf(pnl, 2, 'text-chalk-400'))}>
                    {pnl != null ? fmtUsd(pnl, { sign: true }) : '—'}
                  </span>
                </span>
              </span>
            </li>
          );
        })}
      </ol>
      <div className="hidden overflow-x-auto sm:block">
        <table className="w-full min-w-[840px] text-left text-[13px]">
          <thead>
            <tr className="eyebrow text-[10px]">
              <th className={cx(th, 'pl-5')}>Wallet</th>
              <th className={th}>Market</th>
              <th className={cx(th, 'text-right')}>To liq.</th>
              <th
                className={cx(th, 'cursor-help text-right')}
                title="Orderly’s own estimate. On cross margin the whole account backs the position, so it can be far from the entry price even at high leverage."
              >
                Liq. price
              </th>
              <th className={cx(th, 'text-right')}>Mark</th>
              <th className={cx(th, wide, 'text-right')}>Entry</th>
              <th className={cx(th, wide, 'text-right')}>Size</th>
              <th className={cx(th, 'text-right')}>Value</th>
              <th className={cx(th, 'text-right')}>PnL</th>
              <th className={cx(th, 'pr-5')}>Pool</th>
            </tr>
          </thead>
          <tbody>
            {items.map((p) => {
              const key = positionKey(p);
              const long = p.side === 'long';
              const own = !!mine && p.address === mine;
              const pnl = pnlOf(p);
              return (
                <tr
                  key={key}
                  onMouseEnter={() => onActive(key)}
                  onMouseLeave={() => onActive(null)}
                  className={cx(
                    'border-t border-deep-700/70 transition-colors',
                    own ? 'bg-signal-900/50' : active === key ? 'bg-white/[0.035]' : 'hover:bg-white/[0.025]',
                  )}
                >
                  <td className="py-3 pr-3 pl-5 whitespace-nowrap">
                    <Link
                      href={`/rescue?address=${encodeURIComponent(p.address)}`}
                      className="num text-chalk-200 underline decoration-transparent underline-offset-4 hover:text-chalk-100 hover:decoration-deep-500"
                      title="See this wallet’s cover"
                    >
                      {shortAddr(p.address, 4, 4)}
                    </Link>
                    {own && <span className="ml-2 rounded-xs bg-signal px-1.5 py-0.5 text-[10px] font-semibold text-signal-ink">You</span>}
                    <TierPill tier={p.tier} className="ml-2 align-middle" />
                  </td>
                  <td className="px-3 py-3 whitespace-nowrap">
                    <Link
                      href={`/trade/${encodeURIComponent(p.coin)}`}
                      className="font-medium text-chalk-100 hover:text-signal-400"
                      title={`Open ${p.coin} in the terminal`}
                    >
                      {p.coin}
                    </Link>{' '}
                    <span className="text-[12px]">
                      <SideTag p={p} />
                      {p.margin === 'isolated' && <span className="text-chalk-500"> · isolated</span>}
                    </span>
                  </td>
                  <td className={cx('num px-3 py-3 text-right', distanceTone(p.distancePct, line))}>{dist(p.distancePct)}</td>
                  <td className="num px-3 py-3 text-right text-chalk-300">{p.liqPx != null ? fmtPx(p.liqPx) : '—'}</td>
                  <td className="num px-3 py-3 text-right text-chalk-200">{p.markPx != null ? fmtPx(p.markPx) : '—'}</td>
                  <td className={cx('num px-3 py-3 text-right text-chalk-300', wide)}>{p.entryPx != null ? fmtPx(p.entryPx) : '—'}</td>
                  <td className={cx('num px-3 py-3 text-right', wide, long ? 'text-up' : 'text-down')}>{fmtSize(p.size, 5)}</td>
                  <td className="num px-3 py-3 text-right text-chalk-100">{fmtUsd(p.valueUsd, { decimals: 0 })}</td>
                  <td className={cx('num px-3 py-3 text-right', pnl == null ? 'text-chalk-500' : toneOf(pnl, 2, 'text-chalk-300'))}>
                    {pnl != null ? fmtUsd(pnl, { sign: true }) : '—'}
                  </td>
                  <td className="py-3 pr-5 pl-3">
                    <Pill tone={REACH_TONE[p.reach]} dot>
                      {REACH_LABEL[p.reach]}
                    </Pill>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function RadarView() {
  const { data, isLoading, isError } = usePositions(200);
  const { address: mine } = useWallet();
  const { cfg } = useRules();
  const now = useNow(1000);
  const [side, setSide] = useState<Side>('all');
  const [order, setOrder] = useState<Order>('closest');
  const [active, setActive] = useState<string | null>(null);

  const line = cfg.triggerBufferPct;
  const s = data?.summary;
  const total = s ? s.longUsd + s.shortUsd : 0;

  const { all, nearest, shown, lastLook } = useMemo(() => {
    const items = data?.items ?? [];
    const sorted = [...items].sort(byDistance);
    const picked = side === 'all' ? items : items.filter((p) => p.side === side);
    return {
      all: items,
      nearest: sorted.filter((p) => p.distancePct != null).slice(0, 6),
      // The keeper sends them largest first.
      shown: order === 'closest' ? [...picked].sort(byDistance) : picked,
      lastLook: items.reduce((latest, p) => Math.max(latest, p.checkedAt), 0),
    };
  }, [data, side, order]);

  return (
    <div className="relative isolate">
      <PageBackdrop />
      <main className="mx-auto w-full max-w-6xl px-5 pt-12 pb-24">
        <div className="eyebrow flex items-center gap-2.5 text-signal">
          <span aria-hidden="true" className="h-px w-6 bg-signal/60" />
          Radar
        </div>
        <h1 className="display mt-3 max-w-3xl text-4xl text-chalk-100 sm:text-5xl">Every open position, by distance to liquidation.</h1>
        <p className="mt-5 max-w-2xl text-base leading-relaxed text-chalk-400">
          Everything open on the {BRAND.name} terminal right now, holders and everyone else. The closer a dot is to the
          centre, the closer that position is to being liquidated. The orange ring is where the pool steps in for an
          account it can rescue.
        </p>
        <ModeNote className="mt-6 rounded-lg bg-warn/10 px-4 py-3 text-[13px] text-warn" />

        <section aria-label="Radar" className="plate mt-8 grid lg:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)]">
          <LiveScope items={all} mine={mine} line={line} active={active} onActive={setActive} loading={isLoading} />

          <div className="flex min-w-0 flex-col border-t border-deep-700 lg:border-t-0 lg:border-l">
            <div className="grid grid-cols-2 gap-px bg-deep-700">
              <Stat
                className="bg-deep-850 px-5 py-5"
                label="Open positions"
                loading={isLoading}
                value={s ? s.positions.toLocaleString('en-US') : '—'}
                sub={s ? `in ${s.wallets.toLocaleString('en-US')} ${s.wallets === 1 ? 'wallet' : 'wallets'}` : undefined}
                valueClassName="text-2xl"
              />
              <Stat
                className="bg-deep-850 px-5 py-5"
                label="Within reach"
                loading={isLoading}
                value={s ? s.covered.toLocaleString('en-US') : '—'}
                sub="of a rescue or a refund"
                valueClassName="text-2xl"
              />
              <Stat
                className="bg-deep-850 px-5 py-5"
                label="Long"
                loading={isLoading}
                value={s ? fmtUsdCompact(s.longUsd) : '—'}
                sub={s && total > 0 ? `${Math.round((s.longUsd / total) * 100)}% of open value` : 'open value'}
                valueClassName="text-2xl text-up"
              />
              <Stat
                className="bg-deep-850 px-5 py-5"
                label="Short"
                loading={isLoading}
                value={s ? fmtUsdCompact(s.shortUsd) : '—'}
                sub={s && total > 0 ? `${Math.round((s.shortUsd / total) * 100)}% of open value` : 'open value'}
                valueClassName="text-2xl text-down"
              />
            </div>

            <div className="flex items-center justify-between gap-3 border-y border-deep-700 px-5 py-3">
              <h2 className="eyebrow whitespace-nowrap text-chalk-300">Closest to liquidation</h2>
              {lastLook > 0 && now != null && (
                <span className="eyebrow whitespace-nowrap">
                  <span className="hidden sm:inline">Read </span>
                  {timeAgo(lastLook, now)}
                </span>
              )}
            </div>
            {isLoading ? (
              <div className="space-y-3 p-5" aria-busy="true">
                {Array.from({ length: 5 }, (_, i) => (
                  <Skeleton key={i} className="h-9 w-full" />
                ))}
              </div>
            ) : isError ? (
              <Empty title="Positions are unavailable right now" className="flex-1">
                The pool service did not answer. This page retries on its own.
              </Empty>
            ) : nearest.length === 0 ? (
              <Empty title="Nothing on the dial" icon={<RadarIcon size={20} />} className="flex-1">
                {all.length === 0
                  ? 'Nobody has a position open. When someone opens one on the terminal it shows here within seconds.'
                  : 'The open positions have no liquidation price: their accounts hold more than they could lose.'}
              </Empty>
            ) : (
              <Closest items={nearest} line={line} active={active} onActive={setActive} />
            )}
          </div>
        </section>

        <section aria-label="Open positions" className="panel mt-4 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-deep-700 px-5 py-3">
            <h2 className="text-[15px] font-semibold text-chalk-100">Open positions</h2>
            <div className="flex flex-wrap items-center gap-2">
              <Toggle label="Show" options={SIDES} value={side} onChange={setSide} />
              <Toggle label="Order" options={ORDERS} value={order} onChange={setOrder} />
            </div>
          </div>
          {isLoading ? (
            <div className="space-y-3 p-5" aria-busy="true">
              {Array.from({ length: 6 }, (_, i) => (
                <Skeleton key={i} className="h-6 w-full" />
              ))}
            </div>
          ) : isError ? (
            <Empty title="Positions are unavailable right now">The pool service did not answer. This page retries on its own.</Empty>
          ) : all.length === 0 ? (
            <Empty title="Nobody has a position open" icon={<RadarIcon size={20} />}>
              When someone opens one on the terminal it shows here within seconds.
            </Empty>
          ) : shown.length === 0 ? (
            <Empty title={side === 'long' ? 'No longs are open' : 'No shorts are open'} />
          ) : (
            <Table items={shown} mine={mine} line={line} active={active} onActive={setActive} />
          )}
          {s && s.positions > all.length && (
            <p className="border-t border-deep-700 px-5 py-3 text-xs text-chalk-500">
              Showing the {all.length} largest of {s.positions.toLocaleString('en-US')} open positions.
            </p>
          )}
        </section>

        <section className="mt-12 grid gap-x-10 gap-y-8 sm:grid-cols-3">
          {[
            [
              'Where this comes from',
              `Orderly shows every account’s positions to anyone, with no login. The keeper reads the ones opened through ${BRAND.name}, and this page lists what it found. A position opened on another Orderly front end is in a different account and is not listed.`,
            ],
            [
              'How fresh it is',
              'The keeper reads every open position in one request, every few seconds, and this page asks the keeper every five. Prices, values and profit are as of that look, not tick by tick.',
            ],
            [
              'What the colours mean',
              `Green: the pool can top the account up near the ${BRAND.name} line, and refunds the loss if it is liquidated anyway. Amber: refund only, because the margin is isolated or the leverage leaves no room to add any. Grey: no cover. The line is ${pct(line)} of room on the whole account, so with several positions open it can sit a little off the distance shown. Rescues are best-effort. Refunds are paid as fees arrive.`,
            ],
          ].map(([t, b]) => (
            <div key={t} className="border-t border-deep-600 pt-5">
              <h3 className="text-[15px] font-semibold text-chalk-100">{t}</h3>
              <p className="mt-2 text-sm leading-relaxed text-chalk-400">{b}</p>
            </div>
          ))}
        </section>
      </main>
    </div>
  );
}
