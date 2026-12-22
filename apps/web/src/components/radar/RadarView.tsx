'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { BRAND, type PositionView } from '@app/shared';
import { ModeNote } from '@/components/layout/ModeBadge';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { RadarIcon } from '@/components/ui/icons';
import { Empty, Pill, Segmented, Skeleton, TierPill } from '@/components/ui/primitives';
import { Figure, IconBadge, Page, PageHeader, Tile, TileHead } from '@/components/ui/tiles';
import { REACH_LABEL, REACH_TONE } from '@/lib/cover';
import { cx, fmtPx, fmtSize, fmtUsd, fmtUsdCompact, shortAddr, timeAgo, toneOf } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { usePositions } from '@/lib/keeper';
import { pct, useRules } from '@/lib/rules';
import { useWallet } from '@/lib/wallet';
import { DistanceMeter } from './DistanceMeter';
import { DistanceStrip } from './DistanceStrip';
import { fmtDistance, nearOf, positionKey, sideText, zoneText } from './distance';

type Side = 'all' | 'long' | 'short';
type Order = 'closest' | 'largest';

const SIDES: { id: Side; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'long', label: 'Longs' },
  { id: 'short', label: 'Shorts' },
];

const ORDERS: { id: Order; label: string }[] = [
  { id: 'closest', label: 'Closest' },
  { id: 'largest', label: 'Largest' },
];

/** Closest to liquidation first; a position with no liquidation price goes last. */
const byDistance = (a: PositionView, b: PositionView): number =>
  (a.distancePct ?? Number.POSITIVE_INFINITY) - (b.distancePct ?? Number.POSITIVE_INFINITY) || b.valueUsd - a.valueUsd;

/** Profit or loss at the keeper's last look, from its own entry and mark prices. */
function pnlOf(p: PositionView): number | null {
  if (p.markPx == null || p.entryPx == null) return null;
  return (p.markPx - p.entryPx) * p.size * (p.side === 'long' ? 1 : -1);
}

function YouChip() {
  return <span className="rounded-full bg-brand px-2 py-0.5 text-[10.5px] font-semibold text-brand-ink">You</span>;
}

const LIQ_HINT =
  'Orderly’s own estimate. On cross margin the whole account backs the position, so it can be far from the entry price even at high leverage.';

/** One open position as a soft row: its distance and meter first, then what and whose it is. */
function PositionRow({
  p,
  mine,
  line,
  active,
  onActive,
}: {
  p: PositionView;
  mine: string | undefined;
  line: number;
  active: boolean;
  onActive: (key: string | null) => void;
}) {
  const key = positionKey(p);
  const own = !!mine && p.address === mine;
  const pnl = pnlOf(p);
  const long = p.side === 'long';
  const pnlText = pnl != null ? fmtUsd(pnl, { sign: true }) : '—';
  const pnlTone = pnl == null ? 'text-ink-500' : toneOf(pnl, 2, 'text-ink-400');

  const distance = (
    <>
      <span className={cx('num block text-[15px] leading-none font-semibold tracking-tight', zoneText(p.distancePct, line))}>
        {fmtDistance(p.distancePct)}
      </span>
      <DistanceMeter p={p} line={line} className="mt-2" />
    </>
  );
  const market = (
    <Link
      href={`/trade/${encodeURIComponent(p.coin)}`}
      className="font-semibold text-ink-100 hover:text-brand-400"
      title={`Open ${p.coin} in the terminal`}
    >
      {p.coin}
    </Link>
  );
  const side = (
    <span className={cx('font-medium', long ? 'text-up' : 'text-down')}>
      {sideText(p)}
      {p.margin === 'isolated' && <span className="font-normal text-ink-500"> · isolated</span>}
    </span>
  );
  const wallet = (
    <Link
      href={`/u/${encodeURIComponent(p.address)}`}
      className="num whitespace-nowrap text-ink-300 underline decoration-transparent underline-offset-4 hover:text-ink-100 hover:decoration-paper-500"
      title="See this wallet’s trades and cover"
    >
      {shortAddr(p.address, 4, 4)}
    </Link>
  );

  return (
    <li
      onMouseEnter={() => onActive(key)}
      onMouseLeave={() => onActive(null)}
      className={cx('rounded-[16px] transition-colors', own ? 'bg-iris' : active ? 'bg-paper-750' : 'hover:bg-paper-800')}
    >
      {/* A phone or a narrow window: three short columns, the distance first. */}
      <div className="flex items-center gap-3 px-3 py-3 lg:hidden">
        <div className="w-[4.75rem] shrink-0">{distance}</div>
        <div className="min-w-0 flex-1 text-[13px]">
          <div className="flex items-center gap-1.5 truncate">
            {market} {side}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 truncate text-[12px] text-ink-500">
            {wallet}
            {own && <YouChip />}
            <span className="truncate">· {REACH_LABEL[p.reach]}</span>
          </div>
        </div>
        <div className="shrink-0 text-right text-[13px]">
          <div className="num text-ink-100">{fmtUsd(p.valueUsd, { decimals: 0 })}</div>
          <div className={cx('num mt-0.5 text-[12px]', pnlTone)}>{pnlText}</div>
        </div>
      </div>

      {/* A wide window: everything on one line. */}
      <div className="hidden grid-cols-[8.5rem_minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,0.7fr)_8.75rem] items-center gap-4 px-4 py-3 text-[13px] lg:grid">
        <div>{distance}</div>
        <div className="flex min-w-0 items-center gap-2.5">
          <CoinLogo coin={p.coin} size={28} />
          <div className="min-w-0">
            <div className="truncate">
              {market} {side}
            </div>
            <div className="num mt-0.5 truncate text-[12px] text-ink-500">
              <span title={LIQ_HINT} className="cursor-help">
                Liq. {p.liqPx != null ? fmtPx(p.liqPx) : '—'}
              </span>
              {' · '}Mark {p.markPx != null ? fmtPx(p.markPx) : '—'}
            </div>
          </div>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          {wallet}
          {own && <YouChip />}
          {p.tier && (
            <span className="hidden xl:inline-flex">
              <TierPill tier={p.tier} />
            </span>
          )}
        </div>
        <div className="min-w-0 text-right">
          <div className="num text-ink-100">{fmtUsd(p.valueUsd, { decimals: 0 })}</div>
          <div className="num mt-0.5 truncate text-[12px] text-ink-500">
            {fmtSize(p.size, 5)} at {p.entryPx != null ? fmtPx(p.entryPx) : '—'}
          </div>
        </div>
        <div className={cx('num text-right', pnlTone)}>{pnlText}</div>
        <div className="flex justify-end">
          <Pill tone={REACH_TONE[p.reach]} dot>
            {REACH_LABEL[p.reach]}
          </Pill>
        </div>
      </div>
    </li>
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
  const longShare = s && total > 0 ? s.longUsd / total : 0.5;

  const { all, shown, lastLook } = useMemo(() => {
    const items = data?.items ?? [];
    const picked = side === 'all' ? items : items.filter((p) => p.side === side);
    return {
      all: items,
      // The keeper sends them largest first.
      shown: order === 'closest' ? [...picked].sort(byDistance) : picked,
      lastLook: items.reduce((latest, p) => Math.max(latest, p.checkedAt), 0),
    };
  }, [data, side, order]);

  const unavailable = 'The pool service did not answer. This page retries on its own.';

  return (
    <Page>
      <PageHeader
        title="Live positions"
        description="Open positions, closest to liquidation first."
        icon={
          <IconBadge tint="rose" size="lg">
            <RadarIcon size={20} />
          </IconBadge>
        }
        actions={
          lastLook > 0 && now != null ? (
            <Pill tone="ok" dot>
              Updated {timeAgo(lastLook, now)}
            </Pill>
          ) : undefined
        }
      />
      <ModeNote className="mb-4 rounded-[16px] bg-butter px-4 py-3 text-[13px] text-butter-ink" />

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-12">
        <Tile className="col-span-2 lg:col-span-12">
          <TileHead
            title="How close each position is"
            sub={`Every open position on ${BRAND.name}, placed by its distance to liquidation.`}
            className="mb-4"
          />
          {isError ? (
            <Empty title="Positions are unavailable right now">{unavailable}</Empty>
          ) : (
            <DistanceStrip items={all} mine={mine} line={line} active={active} onActive={setActive} loading={isLoading} />
          )}
        </Tile>

        <Tile className="lg:col-span-3">
          {isLoading ? (
            <Skeleton className="h-16 w-32" />
          ) : (
            <Figure
              label="Open positions"
              value={s ? s.positions.toLocaleString('en-US') : '—'}
              sub={s ? `in ${s.wallets.toLocaleString('en-US')} ${s.wallets === 1 ? 'wallet' : 'wallets'}` : undefined}
            />
          )}
        </Tile>
        <Tile tint="iris" className="lg:col-span-3">
          {isLoading ? (
            <Skeleton className="h-16 w-32 !bg-white/60 dark:!bg-white/[0.08]" />
          ) : (
            <Figure
              label={<span className="text-iris-ink">Within reach</span>}
              value={s ? s.covered.toLocaleString('en-US') : '—'}
              sub="can get a rescue or a refund"
            />
          )}
        </Tile>
        <Tile className="col-span-2 lg:col-span-6">
          {isLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : (
            <>
              <div className="flex items-start justify-between gap-4">
                <Figure label="Long" value={s ? fmtUsdCompact(s.longUsd) : '—'} valueClassName="text-up" />
                <Figure label="Short" value={s ? fmtUsdCompact(s.shortUsd) : '—'} valueClassName="text-down" className="text-right" />
              </div>
              <div
                className="mt-4 flex h-2.5 gap-1"
                role="img"
                aria-label={s && total > 0 ? `${Math.round(longShare * 100)}% of open value is long` : 'No open value'}
              >
                <span className="rounded-full bg-up/70 transition-[flex-grow] duration-500" style={{ flexGrow: longShare }} />
                <span className="rounded-full bg-down/60 transition-[flex-grow] duration-500" style={{ flexGrow: 1 - longShare }} />
              </div>
              <div className="mt-2 flex justify-between text-[12.5px] text-ink-500">
                <span>{s && total > 0 ? `${Math.round(longShare * 100)}% of open value` : 'open value'}</span>
                <span>{s && total > 0 ? `${100 - Math.round(longShare * 100)}%` : ''}</span>
              </div>
            </>
          )}
        </Tile>
      </div>

      <Tile as="section" pad="sm" className="mt-3 sm:mt-4" aria-label="Open positions">
        <div className="flex flex-wrap items-center justify-between gap-3 px-2 pt-1 pb-3">
          <h2 className="text-[14.5px] font-semibold text-ink-100">All open positions</h2>
          <div className="flex flex-wrap items-center gap-2">
            <div role="group" aria-label="Show">
              <Segmented<Side> className="w-[13.5rem]" options={SIDES} value={side} onChange={setSide} />
            </div>
            <div role="group" aria-label="Order">
              <Segmented<Order> className="w-[11rem]" options={ORDERS} value={order} onChange={setOrder} />
            </div>
          </div>
        </div>

        {isLoading ? (
          <div className="space-y-2 px-2 pb-2" aria-busy="true">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-12 w-full rounded-[16px]" />
            ))}
          </div>
        ) : isError ? (
          <Empty title="Positions are unavailable right now">{unavailable}</Empty>
        ) : all.length === 0 ? (
          <Empty
            title="Nobody has a position open"
            icon={
              <IconBadge tint="sky">
                <RadarIcon size={18} />
              </IconBadge>
            }
          >
            When someone opens one on the terminal it shows here within seconds.
          </Empty>
        ) : shown.length === 0 ? (
          <Empty title={side === 'long' ? 'No longs are open' : 'No shorts are open'} />
        ) : (
          <>
            <div className="hidden grid-cols-[8.5rem_minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,0.7fr)_8.75rem] gap-4 px-4 pb-1.5 text-[12px] font-medium text-ink-500 lg:grid">
              <span>To liquidation</span>
              <span>Market</span>
              <span>Wallet</span>
              <span className="text-right">Value</span>
              <span className="text-right">Profit</span>
              <span className="text-right">Pool</span>
            </div>
            <ol className="space-y-0.5">
              {shown.map((p) => {
                const key = positionKey(p);
                return <PositionRow key={key} p={p} mine={mine} line={line} active={active === key} onActive={setActive} />;
              })}
            </ol>
          </>
        )}
        {s && s.positions > all.length && (
          <p className="px-3 pt-3 pb-1 text-[12.5px] text-ink-500">
            Showing the {all.length} largest of {s.positions.toLocaleString('en-US')} open positions.
          </p>
        )}
      </Tile>

      <div className="mt-3 grid gap-3 sm:mt-4 sm:gap-4 md:grid-cols-3">
        {[
          [
            'Where this comes from',
            `Orderly shows every account’s positions to anyone, with no login. The keeper reads the ones opened through ${BRAND.name}, and this page lists what it found. A position opened on another Orderly app is in a different account and is not listed.`,
          ],
          [
            'How fresh it is',
            'The keeper reads every open position every few seconds, and this page asks the keeper every five. Prices, values and profit are as of that look, not tick by tick.',
          ],
          [
            'What the colours mean',
            `Rose: inside the lift line, ${pct(line)} of room on the whole account, where the pool steps in. Butter: within ${pct(nearOf(line))}. Mint: further away. The pill on each row says what the pool can do: a rescue and a refund, a refund only (isolated margin, or leverage that leaves no room), or nothing. With several positions open the line can sit a little off the distance shown. Rescues are best effort; refunds are paid as fees arrive.`,
          ],
        ].map(([t, b]) => (
          <Tile key={t} tint="sand" pad="md">
            <h3 className="text-[14.5px] font-semibold text-ink-100">{t}</h3>
            <p className="mt-2 text-[13.5px] leading-relaxed text-ink-400">{b}</p>
          </Tile>
        ))}
      </div>
    </Page>
  );
}
